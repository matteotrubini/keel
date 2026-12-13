/**
 * session-turns — 「这一段文字要不要/能不能喂给 AgentSession」的唯一单源（#958）。
 *
 * 背景：SDK 的 `AgentSession` 被 `dispose()` 之后不会自我防护——runner 只是被打上 stale 标记，
 * 但 `sdk.js` 仍从 `extensionRunnerRef` 取它，于是「退役会话又被喂一轮」的每一轮都会
 * 全量 `structuredClone` + 每扩展一条 stale 报错（实测单会话 3,659 条 / 9.7 MB 日志）。
 * 补丁层（`patch-extension-runner.ts`）让这个状态**无害**，但真正的问题是**来源**：
 * 往会话里塞文字的地方原先散在 8 个文件、16 处，各写各的 `isStreaming ? steer : sendUserMessage`。
 * 只要还有一处直接调 SDK，就还有一条能喂到退役会话上的路。
 *
 * 所以这里收成两个单源：
 * 1. **退役**：`guardSession()` 在宿主接管会话时包一层 `dispose`，任何来源的 dispose（reload、
 *    force reset、沙盒清理、进程关闭、SDK 自己换会话）都会把该 session 记进 `retired`；
 *    `isRetiredSession()` 是唯一判定。
 * 2. **喂轮**：`promptSession()` / `steerSession()` / `runTurn()` 是唯一出口，退役即抛
 *    `SessionRetiredError`（fail-closed：没有「无记忆跑一轮」的中间态）。其余 `server/**`
 *    禁止直接调用 `sendUserMessage` / `session.steer` / `session.prompt`，由
 *    `tests/unit/session-turn-single-source.test.ts` 静态守卫。
 *
 * 语义选择（#958 讨论结论）：退役是**终态**，不懒重建。重建（`performForceResetConversation`）
 * 走的是「新 session 接管同一个 Conversation」，旧 session 退役后不会再被用到。换绑窗口里
 * 撞上退役的输入**不排队**（队列的排空点只有压缩门开，退役对话永远等不到），而是 fail-closed
 * 地如实报「没投进去」，由宿主转成可见错误——宁可让用户重发，也不留一个永不排空的队列。
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TurnImageContent, TurnPromptDisposition } from "./contracts/session.js";

/** 已退役（dispose 过）的会话对象。按对象身份记，与 `session-identity.ts` 同口径。 */
const retired = new WeakSet<object>();

/** 退役会话收到一轮输入时抛的错。调用方可据此走「留队稍后重投」或如实报错。 */
export class SessionRetiredError extends Error {
	readonly code = "session_retired";

	constructor(detail = "this conversation has been retired") {
		super(`Cannot run a turn: ${detail}. Open the conversation again instead.`);
		this.name = "SessionRetiredError";
	}
}

export function isRetiredSession(session: unknown): boolean {
	return typeof session === "object" && session !== null && retired.has(session);
}

/**
 * SDK 侧兜底：把 `extensionRunnerRef.current` 清掉，让 `sdk.js` 的 `if (!runner) return messages`
 * 生效。`patch-extension-runner.ts` 已经在 SDK 源码里做了同样的事；这里覆盖「跑的是没被补丁
 * 命中过的 SDK 副本」（用户跟随更新的全局 SDK、源码结构变化后补丁降级）的情形。
 */
function clearStaleRunnerRef(session: object): void {
	try {
		const ref = (session as { _extensionRunnerRef?: { current?: unknown } })._extensionRunnerRef;
		if (ref && typeof ref === "object") ref.current = undefined;
	} catch {
		// 私有字段不存在或不可写：退化为「只由补丁层防护」。
	}
}

export function retireSession(session: unknown): void {
	if (typeof session !== "object" || session === null) return;
	retired.add(session);
	clearStaleRunnerRef(session);
}

const GUARD_MARK = Symbol.for("pi-web-ui.session-turns.guarded");

/**
 * 接管一个 `AgentSession`：`dispose()` 一旦发生就把该会话标成退役。幂等。
 * 必须在**宿主拿到会话的第一个地方**调用（`makeConversation` / `bindSession`），
 * 这样「谁 dispose 的」就不重要了——含 SDK 内部的会话替换。
 */
export function guardSession<T extends object>(session: T): T {
	if (typeof session !== "object" || session === null) return session;
	const target = session as T & { dispose?: () => unknown } & { [GUARD_MARK]?: true };
	if (target[GUARD_MARK]) return session;
	const original = target.dispose;
	if (typeof original !== "function") return session;
	Object.defineProperty(target, GUARD_MARK, { value: true, enumerable: false, configurable: false });
	target.dispose = function guardedDispose(this: unknown) {
		retireSession(session);
		return (original as () => unknown).call(this);
	};
	return session;
}

function assertTurnable(session: AgentSession | undefined, action: string): asserts session is AgentSession {
	if (!session) throw new SessionRetiredError(`the conversation for "${action}" is gone`);
	if (isRetiredSession(session)) throw new SessionRetiredError(`the conversation for "${action}" was disposed`);
}

export interface PromptSessionOptions {
	/** 运行中时的投递模式；空闲时仍会传给 SDK 作为竞态兜底。 */
	deliverAs?: "steer" | "followUp";
	/** 随用户消息进入当前轮、当前队列或下一轮的图片块。 */
	images?: TurnImageContent[];
	/** SDK 已决定本轮输入的实际去向；仅 `prompt()` 路径可观测。 */
	onDisposition?(disposition: TurnPromptDisposition): void;
	/** 是否允许 SDK 展开提示词模板与 `/skill:` / 扩展命令；默认 false。 */
	expandPromptTemplates?: boolean;
}

/**
 * 唯一「开一轮 / 投一条用户消息」的出口（SDK `sendUserMessage`）。
 *
 * 刻意**不是 async**：直接把 SDK 的 promise 返回给调用方，微任务时序与改造前完全一致
 * （投递队列的假体测试按 tick 数收尾，多一层 await 就会改变到达顺序）。
 * 退役时用 rejected promise 报错，这样 `void promptSession(...).catch(...)` 依旧成立。
 */
export function promptSession(
	session: AgentSession | undefined,
	text: string,
	options: PromptSessionOptions = {},
): Promise<void> {
	try {
		assertTurnable(session, "prompt");
	} catch (err) {
		return Promise.reject(err);
	}
	// 真 SDK 两套投递口都在；窄测试替身和历史适配器可能只实现老口。
	// 面板输入是外部客户端输入（source: "rpc"），不能用 sendUserMessage() 内部硬编码的 "extension"，
	// 否则防循环 / 记忆类扩展会把用户消息误判成「扩展自发轮次」（#1122）。
	if (typeof session.prompt === "function") {
		return session
			.prompt(text, {
				...(options.images?.length ? { images: options.images } : {}),
				...(options.deliverAs ? { streamingBehavior: options.deliverAs } : {}),
				expandPromptTemplates: options.expandPromptTemplates ?? false,
				source: "rpc",
				...(options.onDisposition ? { preflightResult: options.onDisposition } : {}),
			})
			.then(() => {});
	}
	const content = options.images?.length ? [{ type: "text" as const, text }, ...options.images] : text;
	return options.deliverAs
		? session.sendUserMessage(content, { deliverAs: options.deliverAs })
		: session.sendUserMessage(content);
}

/** 插话只是 `promptSession` 的固定投递模式，保留名称供窄面调用方使用。 */
export function steerSession(
	session: AgentSession | undefined,
	text: string,
	images?: TurnImageContent[],
): Promise<void> {
	return promptSession(session, text, { deliverAs: "steer", ...(images ? { images } : {}) });
}

type TurnPromptOptions = Parameters<AgentSession["prompt"]>[1];

/** 唯一「按 SDK prompt 语义跑一轮」的出口（画布 / 插件等按 `prompt()` 语义调用的地方）。 */
export function runTurn(session: AgentSession | undefined, text: string, options?: TurnPromptOptions): Promise<void> {
	try {
		assertTurnable(session, "run");
	} catch (err) {
		return Promise.reject(err);
	}
	return options ? session.prompt(text, options) : session.prompt(text);
}
