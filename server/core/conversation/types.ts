/**
 * 规范模型（组件唯一的类型源）。
 *
 * 只收各引擎**实际存在**的块类型并集：多一种「将来可能用到」的块，就多一处没人填的洞。
 * 宿主私有字段一律走 `extensions`（组件原样保管、不解释），别往核心上加字段。
 */

export const SCHEMA_VERSION = 1 as const;

/** 引擎标识。组件不认识具体引擎；开放字符串让宿主自带适配器时不必改组件。 */
export type EngineId = string;

/** 有界：单条工具结果、消息总数、单份转录读取上限（沿用宿主既有口径，不新增数字）。 */
export const LIMITS = {
	toolResultChars: 4000,
	messages: 4000,
	transcriptBytes: 64 * 1024 * 1024,
	/** 交接摘要的字符上限（目标窗口未知时的硬底）。 */
	handoffChars: 32_000,
} as const;

export type Block =
	| { type: "text"; text: string; truncated?: boolean }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; argumentsText?: string }
	/** 工具结果文本住在承载它的消息的第一个 text 块里；这里只带关联与错误位。 */
	| { type: "toolResult"; callId: string; isError?: boolean }
	| { type: "image"; dataUrl?: string; mimeType?: string }
	| { type: "notice"; text: string; level?: "info" | "warn" }
	| { type: "custom"; customType: string; data: unknown }
	/** 开放臂：引擎私有块原样带过去。转换器不解释它，目标不认就丢并计数。 */
	| { type: string; raw?: unknown; [k: string]: unknown };

export interface MessageRecord {
	id: string;
	role: "user" | "assistant" | "tool" | "system";
	/** 严格递增（重放时由 `normalize` 保证），否则引擎按时间排序会打乱轮次。 */
	at: number;
	blocks: Block[];
	toolCallId?: string;
	model?: string;
	provider?: string;
	/** 宿主私有：组件原样往返，不解释。 */
	extensions?: Record<string, unknown>;
}

export interface OriginStamp {
	engine: EngineId;
	sessionId: string;
	path?: string;
	importedAt: number;
	/** 源侧指纹（大小 + 更新时间）：用来判断「外面续聊过」。 */
	fingerprint: string;
}

export interface DroppedCount {
	thinking: number;
	toolCalls: number;
	toolResults: number;
	images: number;
}

export function emptyDropped(): DroppedCount {
	return { thinking: 0, toolCalls: 0, toolResults: 0, images: 0 };
}

export type ConversionMode = "restore" | "synthesize" | "handoff";

export type ConversionReason =
	"no-sink" | "verify-failed" | "cwd-missing" | "window" | "engine-unavailable" | "no-bundled-transcript";

export interface MigrationReceipt {
	id: string;
	at: number;
	from: EngineId;
	to: EngineId;
	mode: ConversionMode;
	targetSessionId?: string;
	targetPath?: string;
	coverage: "complete" | "condensed";
	dropped: DroppedCount;
	messages: number;
	bytes: number;
	/** native 没成的原因，UI 直接展示；不许静默降级。 */
	reason?: ConversionReason;
}

export interface ConversationProvenance {
	/** 当前承载这份对话的引擎。 */
	engine: EngineId;
	/** 引擎原生续聊句柄（`driverSessionId` / `sessionFile` 一类）。 */
	driverSessionId?: string;
	origin?: OriginStamp;
	migrations?: MigrationReceipt[];
}

export interface ConversationRecord {
	schemaVersion: typeof SCHEMA_VERSION;
	id: string;
	title: string;
	/** 归属键（项目 / 对话列表）。组件只当不透明字符串。 */
	scope: string;
	/** 引擎定位转录用：必须是会话自己的目录，不是「当前打开的项目」。 */
	cwd: string;
	createdAt: number;
	updatedAt: number;
	pinned?: boolean;
	messages: MessageRecord[];
	provenance: ConversationProvenance;
	extensions?: Record<string, unknown>;
}

export interface ConversationSummary {
	id: string;
	title: string;
	scope: string;
	cwd: string;
	engine: EngineId;
	updatedAt: number;
	createdAt: number;
	pinned?: boolean;
	messages: number;
}

/** 列表扫描出的源会话元数据（只 peek，不整份解析）。 */
export interface SourceSessionMeta {
	engine: EngineId;
	/** 源引擎自己的会话 id。 */
	externalId: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	sourcePath: string;
}

export interface EngineCapability {
	id: EngineId;
	/** 能不能被目标引擎原生 resume。 */
	native: boolean;
	blocks: Partial<Record<"thinking" | "toolCall" | "toolResult" | "image", boolean>>;
	maxPromptBytes?: number;
}

export interface SinkPlan {
	engine: EngineId;
	/** 最终落点（写 tmp 的兄弟目录）。 */
	targetPath: string;
	/** 目标会话 id（幂等复用历史 receipt 里的值）。 */
	targetSessionId: string;
	mode: Exclude<ConversionMode, "handoff">;
	dropped: DroppedCount;
	messages: number;
	approxBytes: number;
	warnings: string[];
}

export interface SinkReceipt {
	engine: EngineId;
	targetPath: string;
	targetSessionId: string;
	bytes: number;
	messages: number;
	dropped: DroppedCount;
}

export type VerifyOutcome = { ok: true } | { ok: false; reason: "verify-failed"; detail?: string };

export interface ConvertPreview {
	id: string;
	target: EngineId;
	mode: ConversionMode;
	reason?: ConversionReason;
	targetPath?: string;
	targetSessionId?: string;
	dropped: DroppedCount;
	messages: number;
	approxBytes: number;
	warnings: string[];
}

export interface ConvertResult {
	id: string;
	target: EngineId;
	/** `refused` = 什么都没改（宿主策略拒绝）；`converted` = 记录已更新。 */
	outcome: "converted" | "refused";
	mode?: ConversionMode;
	receipt?: MigrationReceipt;
	/** 仅 handoff 模式：宿主把它作为新引擎会话的首条上下文投进去。 */
	handoffContext?: string;
	/** 拒绝原因或降级原因（`verify-failed` 一类），UI 直接展示。 */
	reason?: string;
}

export interface Refusal {
	reason: string;
}

export interface HostDump {
	/** 端口 → 用的哪个实现（默认实现标 `default`）。 */
	ports: Record<string, string>;
	engines: { id: EngineId; source: boolean; sink: boolean }[];
}
