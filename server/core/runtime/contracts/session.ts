import type { ConversationId } from "./ids.js";
import type { QueuedImageRef, QueuedPromptAttachment, ServerMessage, UiToolPromptOverride } from "../protocol.js";

/** SDK image block 的窄面；其它层不直接依赖 SDK 类型。 */
export interface TurnImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

/**
 * 一次用户输入的统一载荷。`text` 是真正喂给模型的正文，`visibleText` 只用于标题、
 * 乐观回显等 UI 场景，`attachments` 只保存无内联字节的结构化引用。
 */
export interface TurnInput {
	text: string;
	clientId?: string;
	visibleText?: string;
	images?: TurnImageContent[];
	queuedImages?: QueuedImageRef[];
	attachments?: QueuedPromptAttachment[];
}

/**
 * SDK `settingsManager` 的窄面：只声明内核真的用到的「落盘 / 查询」口。
 * 默认模型、思考档的持久化本来就归 SDK 设置层，内核不复写一份。
 */
export interface SessionSettingsPort {
	setDefaultModelAndProvider?(provider?: string, modelId?: string): void;
	setModelThinkingLevel?(provider: string, modelId: string, level: string): void;
	getEnabledModels?(): string[] | undefined;
}

/**
 * 新树对「一轮对话的宿主会话」的全部要求。真身是 SDK 的 `AgentSession`，
 * 但只有 `domains/turns/feed.ts` 与 `adapters/sdk/**` 允许知道这一点，其它层只认这个窄面。
 */
export interface TurnCapableSession {
	readonly sessionId?: string;
	readonly sessionFile?: string;
	readonly messages?: readonly unknown[];
	readonly isStreaming?: boolean;
	readonly thinkingLevel?: string;
	readonly model?: unknown;
	dispose(): void;
	abort?(): Promise<void> | void;
	getLastAssistantText?(): string | undefined;
	getAvailableThinkingLevels?(): string[];
	subscribe?(listener: (event: unknown) => void): () => void;
	/**
	 * 压缩上下文（模型主动压缩 `compact_context` 的唯一执行口）：指令文本由宿主拼好。
	 * 缺省 = 该会话不支持主动压缩（调用方自己判，别假装成功）。
	 */
	compact?(instructions?: string): Promise<unknown> | unknown;
	/** 清空 SDK 的两条输入队列，返回仅用于兼容对账的文本副本。 */
	clearQueue?(): { steering: string[]; followUp: string[] };
	/** 换模型：参数据是 SDK 的模型对象（由 `ModelAdminPort` / catalog 解析后传进来）。 */
	setModel?(model: unknown): Promise<void> | void;
	setThinkingLevel?(level: string, options?: { persist?: boolean }): void;
	/**
	 * 追加一条 **custom 消息**（参与模型上下文、带 `details`、可选触发新一轮）。
	 *
	 * 与「喂一轮」不同的地方：它不是用户消息，`triggerTurn: false` 时**不改相位**、不烧一轮 token，
	 * 只把事实落进转录 —— 后台任务状态通知就走这里（面板从转录派生，纯文本它读不出来）。
	 * 缺省 = 该引擎不支持结构化旁述，调用方自己回退。
	 */
	sendCustomMessage?(
		message: { customType: string; content: unknown; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
	settingsManager?: SessionSettingsPort;
}

/**
 * **结构化旁述**的载荷：`customType` 决定前端把它读成哪一类，`details` 是给派生/展示的结构化事实
 * （不进模型上下文）。`triggerTurn: true` 时在空闲态自动开新一轮、在流式态插队（steer）发给 AI。
 */
export interface NoteStructured {
	customType: string;
	details?: unknown;
	triggerTurn?: boolean;
}

export interface TurnStartOptions {
	/**
	 * 运行中时的投递语义。空闲时也会把同一个值交给 SDK 作为竞态兜底：
	 * 投递前恰好有别的输入启动新一轮时，当前输入仍按这个模式入队。
	 */
	deliverAs?: "steer" | "followUp";
	turnId?: string;
	/** SDK 实际把输入当作已启动、已排队或扩展已处理。 */
	onDisposition?(disposition: TurnPromptDisposition): void;
}

export type TurnPromptDisposition = "started" | "queued" | "handled";

export interface TurnEvents {
	onStreamingChanged?(conversationId: ConversationId, streaming: boolean, at: number): void;
	/**
	 * 一轮收口。`aborted` 是被掐断（用户插话 / 停止），**不等于** `done`：
	 * `prompt()` 中止时也正常 resolve，所以中止判定由喂轮侧的 SDK 信号给出，别拿喂轮结果当完成。
	 * `error` 只在 `failed` 时给，订阅方（账本 / 完成通知）拿它当原因原文。
	 */
	onTurnSettled?(conversationId: ConversationId, outcome: TurnOutcome, at: number, error?: unknown): void;
}

export type TurnOutcome = "done" | "failed" | "aborted";

/** 工具清单里的一条（SDK `ToolInfo` 的窄面：只留 `tool_info` 载荷要用的字段）。 */
export interface ToolSummaryView {
	name: string;
	namespace?: { name?: string };
	exposure?: string;
	description?: unknown;
	parameters?: unknown;
	promptGuidelines?: unknown;
	sourceInfo?: unknown;
}

/** `getToolDefinition()` 的窄面：`tool_info` / `tool_prompt` 只读这三段文案。 */
export interface ToolDefinitionView {
	description?: unknown;
	promptSnippet?: unknown;
	promptGuidelines?: unknown;
}

/**
 * 会话里的工具库存：`get_tool_info` / `get_tool_prompt` 的唯一事实源。
 * 真身是 SDK `AgentSession` 的三个只读方法，但 SDK 类型只许出现在 `adapters/sdk/tool-inspector.ts`。
 */
export interface ToolInventory {
	getAllTools(): readonly ToolSummaryView[];
	getToolDefinition(name: string): ToolDefinitionView | undefined;
	getActiveToolNames(): readonly string[];
}

export type ToolInfoPayload = Omit<Extract<ServerMessage, { type: "tool_info" }>, "type">;
export type ToolPromptPayload = Omit<Extract<ServerMessage, { type: "tool_prompt" }>, "type">;

/** `tool_info` 载荷的原料：覆盖应用之前的默认文案 + 是否在活动集里（与老实现 `RawToolDefinition` 同形）。 */
export interface ToolInfoRaw {
	label?: unknown;
	description?: unknown;
	promptSnippet?: unknown;
	promptGuidelines?: unknown;
	parameters?: unknown;
	sourceInfo?: unknown;
}

/**
 * `get_tool_info` / `get_tool_prompt` 的宿主侧两件事：
 *
 * 1. 提示词覆盖的解析（`terminal` / `conversation` 的别名与遗留名归一）——宿主 `server/tool-prompt-overrides.ts` 是单源；
 * 2. 帧载荷的截断白名单（`TOOL_PARAMETERS_CAP` 等）——64KB 红线的一部分，宿主 `server/tool-info.ts` 是单源。
 *
 * 内核不复制这两套策略：它只投影「哪条工具、默认文案是什么、是否活动」，载荷形状归端口。
 */
export interface ToolInfoPort {
	promptOverrideOf(name: string): UiToolPromptOverride | null;
	/** `base` 为空 = 这条工具不存在（回 `found: false`，与老实现同口径）。 */
	presentInfo(input: {
		name: string;
		base?: ToolInfoRaw;
		override: UiToolPromptOverride | null;
		active: boolean;
	}): ToolInfoPayload;
}
