import type { Conversation, ConversationCompaction } from "../kernel/conversation/index.js";

/**
 * SDK 会话事件 → 对话的压缩门态（#1042 的单源）。
 *
 * 背景：0.126 起「正在压缩上下文」的横幅彻底没了——不是前端删了组件，而是服务端整条链路
 * `compaction_start/end → conv.compaction → 状态帧 compaction` 断了（`compaction-state.ts` 成了孤儿）。
 * 这里把「事件怎么翻译成门态」收成纯函数，出帧与 sidecar 都只读它的结果。
 *
 * 门有两相：`queued`（已请求、回合成口后才压）与 `running`（真在压）。两者都关门，
 * 但只有 `running` 上横幅（`Conversation.compactionView()`）。
 */

/** SDK 会发的压缩事件（AgentSession 的 `subscribe`，见 SDK 的会话事件类型）。 */
type CompactionEvent =
	{ type: "compaction_start"; reason?: string } | { type: "compaction_end"; reason?: string; aborted?: boolean };

function isCompactionEvent(event: unknown): event is CompactionEvent {
	if (!event || typeof event !== "object") return false;
	const type = (event as { type?: unknown }).type;
	return type === "compaction_start" || type === "compaction_end";
}

function reasonOf(event: CompactionEvent): string {
	const reason = typeof event.reason === "string" && event.reason.trim() ? event.reason.trim() : "manual";
	return reason;
}

/**
 * 把一条会话事件落到对话的压缩门态上，返回「门态是否真的变了」——
 * 变了才需要重出一帧（SDK 会重复发，`reason` 相同的 start 不该再触发）。
 */
export function applySessionCompactionEvent(conv: Conversation, event: unknown, now = Date.now()): boolean {
	if (!isCompactionEvent(event)) return false;
	if (event.type === "compaction_start") {
		// 已经在跑就不改计时（SDK 会重发 start）：横幅的秒数应该是「真压了多久」，
		// 而不是从「请求」算起的那段（那段里回合还在收尾，压根本没开始）。
		const previous = conv.compaction;
		const startedAt = previous?.phase === "running" ? previous.startedAt : now;
		return conv.setCompaction({ reason: reasonOf(event), startedAt, phase: "running" });
	}
	return conv.setCompaction(null);
}

/** 显式请求的压缩（工具 / 命令）：SDK 的 `compaction_start` 还没到，门先关上（横幅不亮）。 */
export function markQueuedCompaction(conv: Conversation, reason = "manual", now = Date.now()): boolean {
	return conv.setCompaction({ reason, startedAt: now, phase: "queued" });
}

/** sidecar 只存「谁、从何时」：与门态的 `phase` 无关（开门 / 关门两种时机都会写）。 */
export type CompactionMark = Pick<ConversationCompaction, "reason" | "startedAt">;

/** 压缩 sidecar 的宿主端口（实现在 `server/compaction-state.ts`）：内核只认这三件事。 */
export interface CompactionMarkerPort {
	/** 压缩开始：落「上次压缩未完成」的标记（失败不该影响压缩本身）。 */
	mark(file: string, state: CompactionMark): void | Promise<void>;
	/** 压缩正常结束 / 取消：清掉标记。 */
	finish(file: string): void;
	/** 打开会话时消费一次：上次压缩被打断则返回它的原因。 */
	consume(file: string): CompactionMark | undefined;
}

/** SDK 的 `queue_update`（插话/跟进队列的唯一真相，#1055）→ 对话排队镜像；返回是否处理了该事件。 */
export function applyQueueUpdateEvent(conv: Conversation, event: unknown): boolean {
	const e = event as { type?: string; steering?: readonly string[]; followUp?: readonly string[] };
	if (e?.type !== "queue_update") return false;
	conv.queues.reconcile("steer", e.steering ?? []);
	conv.queues.reconcile("followUp", e.followUp ?? []);
	return true;
}

/** SDK 的 `auto_retry_start/end` → 对话自动重试态；返回状态是否变化。 */
export function applySessionRetryEvent(conv: Conversation, event: unknown): boolean {
	if (!event || typeof event !== "object") return false;
	const e = event as {
		type?: unknown;
		attempt?: unknown;
		maxAttempts?: unknown;
		delayMs?: unknown;
		errorMessage?: unknown;
	};
	if (e.type === "auto_retry_start") {
		return conv.setRetry({
			attempt: typeof e.attempt === "number" && Number.isFinite(e.attempt) ? e.attempt : 1,
			maxAttempts: typeof e.maxAttempts === "number" && Number.isFinite(e.maxAttempts) ? e.maxAttempts : 0,
			delayMs: typeof e.delayMs === "number" && Number.isFinite(e.delayMs) ? e.delayMs : 0,
			errorMessage: typeof e.errorMessage === "string" ? e.errorMessage : "",
		});
	}
	if (e.type === "auto_retry_end") {
		return conv.setRetry(null);
	}
	return false;
}

export function subscribeSessionCompactionAndRetry(opts: {
	session: { subscribe?: (listener: (event: unknown) => void) => () => void };
	conv: Conversation;
	sessionFile?: string;
	compactionMarker?: {
		mark: (sessionFile: string, state: import("../kernel/conversation/index.js").ConversationCompaction) => unknown;
		finish: (sessionFile: string) => void;
	};
	trackToolEvent: (event: unknown) => void;
	requestPublish: () => void;
	requestOwnerPublish: () => void;
	drainParkedPrompts: () => void;
}): (() => void) | undefined {
	return opts.session.subscribe?.((event) => {
		opts.trackToolEvent(event);
		if (applyQueueUpdateEvent(opts.conv, event)) return void opts.requestPublish();
		if (applySessionRetryEvent(opts.conv, event)) return void opts.requestOwnerPublish();
		if (!applySessionCompactionEvent(opts.conv, event)) return;
		if (opts.conv.compaction && opts.compactionMarker && opts.sessionFile) {
			void Promise.resolve(opts.compactionMarker.mark(opts.sessionFile, opts.conv.compaction)).catch(() => {});
		} else if (!opts.conv.compaction && opts.compactionMarker && opts.sessionFile) {
			opts.compactionMarker.finish(opts.sessionFile);
		}
		opts.requestPublish();
		if (!opts.conv.compaction) opts.drainParkedPrompts();
	});
}

export function bindSessionFileWithNotice(
	registry: {
		bindSessionFile: (id: string, file: string) => string | undefined;
		get: (id: string) => Conversation | undefined;
	},
	transport: { isClosed: () => boolean; send: (msg: import("../protocol.js").ServerMessage) => void },
	conv: Conversation,
	sessionFile: string,
): void {
	// `bindSessionFile` 返回被顶掉的对话（#1040）：同转录换主人时摘掉旧 sessionFile 并通知用户。
	const displaced = registry.bindSessionFile(conv.id, sessionFile);
	const previous = displaced ? registry.get(displaced) : undefined;
	if (!previous || transport.isClosed()) return;
	transport.send({
		type: "notice",
		level: "warning",
		text: `对话「${previous.meta.title}」的转录已交给「${conv.meta.title}」持有（同一份转录只允许一个持有者）`,
		textEn: `The transcript of "${previous.meta.title}" is now held by "${conv.meta.title}" (one holder per transcript)`,
	});
}
