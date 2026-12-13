import type { PromptAttachment, UiMessage } from "../protocol.js";

/**
 * 插件侧的窄类型（内核只声明「插件能看到 / 发起什么」，实现归宿主 `server/plugins.ts`）。
 *
 * 抽这一层的理由：`engine-service.ts` 是引擎契约，它只要知道这些形状，
 * 不需要认识 60 个成员的 `PluginHost`。宿主侧的结构实现天然满足这些接口 ——
 * 所以这里的字段必须与宿主定义**逐字一致**（参数位置的结构兼容是反变的，
 * 少一个必填字段，宿主就实现不了这个契约）。
 */

/** 插件发起的一次对话请求。 */
export interface PluginChatRequest {
	independent?: boolean;
	attachments?: PromptAttachment[];
	text: string;
	accountId?: string;
	cwd?: string;
	/**
	 * 本次进程内的对话句柄（`c-1` 这种自增 id）：重启就变，**不能**当稳定身份存盘。
	 * 传了就先找开着的这条对话复用；找不到会退化到本插件账号下的活动对话 / 新建。
	 */
	conversationId?: string;
	/**
	 * 稳定身份 = 会话文件（`meta.sessionFile`）。插件想让「同一个聊天对象始终是同一段对话」
	 * （跨进程重启也一样）就把上次拿到的 `sessionId` 回传：没开着时宿主会先续开它。
	 */
	sessionId?: string;
	/**
	 * 会话标题：插件要「固定的一条对话」（例如所有 QQ 消息都进同一段「QQ 对话」）时用它把标题钉住，
	 * 宿主负责写进会话文件，重启续开也还在。
	 */
	title?: string;
	model?: string;
	thinkingLevel?: string;
}

/** 插件按「哪个客户端 / 哪条对话」查当前可见面。 */
export interface PluginConversationQuery {
	clientId?: string;
	fallback?: "latest-non-subagent";
}

/** 插件读到的一轮对话快照。 */
export interface PluginConversationSnapshot {
	clientId: string;
	conversationId: string;
	isSubagent: boolean;
	sessionId?: string;
	sessionFile?: string;
	sessionDir?: string;
	title: string;
	model?: string;
	/**
	 * 执行这一轮的引擎（`pi` / `dsh` / `claude` / `codex` / `agy` / `durable`）。
	 * 额度类插件靠它分清「谁在花订阅」：同一个 `claude-sonnet-4-6` 在 Antigravity 上花的是 agy 的额度。
	 */
	engine?: string;
	at: number;
	isStreaming: boolean;
	messages: UiMessage[];
	streamingMessage: UiMessage | null;
	stats: {
		totalMessages: number;
		tokens: { input: number; output: number; total: number };
		cost: number;
	};
}

/** 插件订阅的工具执行事件（`onToolEvent` 的回包）。 */
export interface PluginToolEvent {
	phase: "start" | "end";
	toolName: string;
	conversationId: string;
	toolCallId?: string;
	durationMs?: number;
	isError?: boolean;
}

/** 插件订阅的运行事件（`onRunEvent` 的回包）。 */
export interface PluginRunEvent {
	sessionId?: string;
	type:
		"run_start" | "run_end" | "turn_start" | "turn_end" | "turn_first_token" | "message" | "tool_start" | "tool_end";
	conversationId?: string;
	clientId?: string;
	runId?: string;
	at: number;
	task?: string;
	message?: UiMessage;
	toolCallId?: string;
	toolName?: string;
	argsText?: string;
	resultText?: string;
	durationMs?: number;
	isError?: boolean;
	stopReason?: string;
}

/** 插件注册给智能体的工具（`engine-service` 只用它的名字与描述做投影）。 */
export interface PluginAgentTool {
	pluginId?: string;
	name: string;
	label?: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: Record<string, unknown>;
	namespace?: { name: string; description?: string; instructions?: string };
	exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	/**
	 * 声明工具是否为只读：
	 * - `boolean`：静态只读 / 非只读；
	 * - 函数：按本次调用参数动态判定（如按 `action` / `op` 区分读写）；
	 * - 缺省：未声明（在只读模式 / 只读子代理下默认拒绝）。
	 */
	readOnly?: boolean | ((params: Record<string, unknown>) => boolean);
	/**
	 * 外部工具（如 MCP `annotations.readOnlyHint`）提供的非受信任只读提示：
	 * 仅当服务器/工具被信任时才生效，不直接等同于受信任的 `readOnly`。
	 */
	readOnlyHint?: boolean;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: (partial: unknown) => void,
	): Promise<unknown>;
}

/** 随手问要读的「哪条对话」（协议里 `QuickAskContextSource` 的 conversation 分支）。 */
export type QuickAskConversationSource = Extract<
	import("../protocol.js").QuickAskContextSource,
	{ kind: "conversation" }
>;

/** 随手问读到的一轮对话。 */
export interface QuickAskConversationSnapshot {
	name: string;
	path?: string;
	cwd?: string;
	messages: { role: "user" | "assistant"; content: string }[];
}

/**
 * 插件工具「装进已经开着的会话」的宿主能力（单源：宿主 `syncPluginToolsIntoSession`）。
 *
 * 为什么必须是端口而不是内核自己写：SDK 的会话工具表只在**创建期**组（`createAgentSessionFromServices`
 * 的 `customTools` 一旦建好就不再重读），改插件目录之后要就地改 `_customTools` 再 `_refreshToolRegistry()`
 * ——这已经踩在 SDK 的私有字段上，而宿主里早就有一份能用的实现（`server/plugins.ts`，pi 引擎一直在用）。
 * 内核再写一份 = 两套私有字段假设，SDK 一动两边各自坏。
 *
 * 缺省（宿主没注入）= 插件工具只在开会话时装配，已开的会话**不会被就地刷新**；不是错误，等下一轮开
 * 会话自然生效（`PluginAgentTools.defsFor` 每次开会话都重算）。
 */
export interface PluginToolSyncPort {
	/**
	 * 把 `defs` 同步进 `session` 的工具表，并把上一批里已经不在 `defs` 里的名字摘掉。
	 * 返回本次生效的工具名集合；宿主拿不到 SDK 私有口（字段/刷新函数都不在）时返回 `null`（调用方据此保持原样）。
	 */
	syncIntoSession(
		session: unknown,
		defs: readonly unknown[],
		prevNames: ReadonlySet<string>,
	): ReadonlySet<string> | null;
}
