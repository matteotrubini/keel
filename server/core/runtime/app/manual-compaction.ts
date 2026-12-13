/**
 * 模型主动压缩（`compact_context`）：**排队 → 回合结束后执行**。
 *
 * 工具在回合中间被调用，那时不能真压（会 abort 掉这一轮）；所以工具只登记请求并把压缩门关上
 * （`markQueuedCompaction`），回合收口后由 `runManualCompaction()` 真正调 `session.compact()`。
 * 指令文本归宿主（`buildCompactionInstructions`），这里只存「要执行什么」——
 * 状态与执行在内核，文案与判定在宿主叶子，两边都不复制对方的逻辑。
 *
 * **正文单源**：模型自写的 `summary` 不交给摘要模型，而是由宿主装在会话上的压缩补丁
 * （`installCompactionInstructions` 的 `takeProvidedSummary`）在压缩时直接取走——取走即这次请求
 * 已执行（`takePendingCheckpoint`），所以「自动阈值压缩先跑」和「收口后手动压缩」永远只压一次，
 * 也不会为了同一份正文再发一次摘要请求。
 *
 * **立即压缩**：`compact_context` 的工具结果带 `terminate`，这一轮在工具返回后就地收口，
 * 于是「登记 → 收口 → 压缩」之间没有任何空窗（旧实现里模型会接着干很久，压不压得上全看它肯不肯停）。
 * 门（`queued`）的唯一含义就是「有请求排着」，所以 `clearManualCompaction()` 负责把门一并打开。
 *
 * **不丢**：请求同时落到会话 sidecar（`<sessionFile>.pending-compaction.json`，宿主叶子
 * `server/pending-checkpoint-store.ts`）——进程恰好在「工具返回 → 压缩开始」那几毫秒里被杀时，
 * 下次打开会话会把正文读回来当 pending（`restoreManualCompaction`，**不关门**：没人说话就没有回合可压），
 * 由下一次收口补做。
 */
import type { HostToolPorts } from "../contracts/host-tools.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { markQueuedCompaction } from "./session-compaction.js";

export interface ManualCompactionRequest {
	/** 已经拼好的压缩指令（宿主 `buildCompactionInstructions` 的产物）。 */
	instructions: string;
	focus: string;
	keepRecentTokens?: number;
	summary?: string;
	/** 压完自动续接一轮（工具路径：模型不该因为压缩而把活干到一半停下）。 */
	resume?: boolean;
	/** 从 sidecar 读回来的（进程重启后补做的），只用于文案。 */
	restored?: boolean;
}

/**
 * 待执行压缩正文的持久化边（实现归宿主：内核不碰 fs）。
 * 只在「已登记、还没压」那段窗口里有值；执行 / 被取走 / 会话打开消费即删。
 */
export interface PendingCheckpointStorePort {
	save(file: string, request: ManualCompactionRequest): void | Promise<void>;
	/** 会话打开时消费一次；过期或不合格的由实现丢弃并返回 undefined。 */
	take(file: string): ManualCompactionRequest | undefined;
	clear(file: string): void;
}

/** 按对话记账（`WeakMap`：对话退役即回收，不会漏一条永远等不到回合结束的请求）。 */
const pending = new WeakMap<Conversation, ManualCompactionRequest>();

function sessionFileOf(conv: Conversation): string | undefined {
	const file = conv.meta.sessionFile;
	return typeof file === "string" && file ? file : undefined;
}

/** sidecar 失败影响不到压缩本身：写不进去 = 下次重启少一层保险，不是错误。 */
function persist(conv: Conversation, request: ManualCompactionRequest, store?: PendingCheckpointStorePort): void {
	const file = sessionFileOf(conv);
	if (!file || !store) return;
	try {
		void Promise.resolve(store.save(file, request)).catch(() => {});
	} catch {
		/* 同步抛也吞掉：见上 */
	}
}

function forget(conv: Conversation, store?: PendingCheckpointStorePort): void {
	const file = sessionFileOf(conv);
	if (!file || !store) return;
	try {
		store.clear(file);
	} catch {
		/* 同 persist */
	}
}

/** 登记一次手动压缩：门立刻关上（压缩开始前不再接新回合，也不许外部投递挤进来）。 */
export function requestManualCompaction(
	conv: Conversation,
	request: ManualCompactionRequest,
	store?: PendingCheckpointStorePort,
): void {
	pending.set(conv, request);
	markQueuedCompaction(conv, "manual");
	persist(conv, request, store);
}

/**
 * 会话打开时把上次没执行完的请求读回来（句读即删）。
 *
 * **不关门**：这条对话可能一直没人说话，关了门只会把投递全 park 住而永远等不到排空点；
 * 请求就在 `pending` 里，下一次收口时 `runManualCompaction()` 自然补做。
 */
export function restoreManualCompaction(
	conv: Conversation,
	file: string | undefined,
	store?: PendingCheckpointStorePort,
): ManualCompactionRequest | undefined {
	if (!file || !store) return undefined;
	let request: ManualCompactionRequest | undefined;
	try {
		request = store.take(file);
	} catch {
		return undefined;
	}
	if (!request) return undefined;
	const restored: ManualCompactionRequest = { ...request, restored: true };
	pending.set(conv, restored);
	return restored;
}

export function hasManualCompaction(conv: Conversation): boolean {
	return pending.has(conv);
}

/** 读（不取）：回合收口要执行的那次请求。正文留给压缩补丁在压缩时消费，避免压两遍。 */
export function peekManualCompaction(conv: Conversation): ManualCompactionRequest | undefined {
	return pending.get(conv);
}

/**
 * 取走模型自写的正文（压缩内容单源）：谁先压谁用。取走 = 这次请求已执行，
 * 收口路径之后找不到请求自然不会再压第二遍；自动阈值压缩抢先时也同样吃这份正文。
 * 没正文（宿主没递 / 模型没写）就不取：留给收口路径按普通压缩跑，回落 SDK 摘要。
 */
export function takePendingCheckpoint(conv: Conversation, store?: PendingCheckpointStorePort): string | undefined {
	const request = pending.get(conv);
	if (!request?.summary) return undefined;
	pending.delete(conv);
	forget(conv, store);
	return request.summary;
}

/** 收口路径的收尾（成功 / 失败都要清）：请求已消费是常态，这里只兜底没被消费的那次。
 *
 * 同时**把门打开**：`queued` 相的语义只有「有请求排着」，请求没了门就得开，否则这条对话
 * 会把后续投递全部 park 住（旧实现只在 catch 里清门，成功路径全指望 SDK 的 `compaction_end`）。
 * 返回是否真的改了门态（`running` 相不碰：那是真在压，开门会放进新回合）。
 */
export function clearManualCompaction(conv: Conversation, store?: PendingCheckpointStorePort): boolean {
	pending.delete(conv);
	forget(conv, store);
	if (conv.compaction?.phase !== "queued") return false;
	return conv.setCompaction(null);
}

/**
 * 消息体量粗估（字符数 / 4）：只用于给工具判断「现在值不值得压」和推 `keepRecentTokens` 默认值。
 *
 * 只数 `text` 块会把长会话估小一个数量级——思考块与工具调用参数（bash 命令、大段 JSON）
 * 不进 `text`，而它们往往占多数；低估会让「历史太短」误判、也让保留范围偏小，
 * 所以这里把所有模型可见的文字来源都算进去。
 */
export function estimateContextStats(messages: readonly unknown[]): { messageCount: number; estimatedTokens: number } {
	let chars = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown })?.content;
		if (typeof content === "string") {
			chars += content.length;
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			const b = block as { text?: unknown; thinking?: unknown; arguments?: unknown } | null;
			if (typeof b?.text === "string") chars += b.text.length;
			else if (typeof b?.thinking === "string") chars += b.thinking.length;
			else if (b?.arguments !== undefined) {
				try {
					chars += JSON.stringify(b.arguments)?.length ?? 0;
				} catch {
					// 循环引用等序列化不了的值：这笔开销宁可少算，也不要让工具调用失败。
				}
			}
		}
	}
	return { messageCount: messages.length, estimatedTokens: Math.ceil(chars / 4) };
}

/**
 * 把 `compact_context` 挂到一条对话上：定义归宿主（`HostToolPorts.compactContext`），
 * 这里只递上下文与两件内核能力（体量 / 排队）。
 */
export function compactContextToolsOf(input: {
	hostTools?: HostToolPorts;
	conv: Conversation;
	isBotFace: boolean;
	lang(): string;
	messages(): readonly unknown[];
	pendingCheckpoint?: PendingCheckpointStorePort;
}): unknown[] {
	const make = input.hostTools?.compactContext;
	if (!make || input.isBotFace) return [];
	const tool = make(
		{
			clientId: input.conv.meta.clientId,
			cwd: input.conv.meta.cwd,
			conversationId: input.conv.id,
			sessionFile: () => input.conv.meta.sessionFile,
			lang: input.lang,
		},
		{
			stats: () => estimateContextStats(input.messages()),
			enqueue: (request) => requestManualCompaction(input.conv, request, input.pendingCheckpoint),
		},
	);
	return tool ? [tool] : [];
}
