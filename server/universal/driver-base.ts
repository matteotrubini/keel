import type { PromptAttachment, AgentEngineCapabilities, SlashCommandInfo } from "../protocol.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { turnCostOf, type CostBasis, type TurnCostInput, type TurnCostResult } from "./turn-cost.js";
import type { InternalMcpToolDef } from "./internal-mcp.js";
import { THINKING_LEVELS } from "../core/runtime/thinking-levels.js";

export interface AgentCapabilities {
	supportsTreeFork?: boolean;
	supportsHistoryEdit?: boolean;
	supportsToolPromptOverride?: boolean;
	supportsModelSwitch?: boolean;
	supportsThinkingLevels?: boolean;
	supportsAskUser?: boolean;
	nativeAskUser?: boolean;
	supportsSubagents?: boolean;
	/**
	 * The engine can inject a follow-up into the turn that is currently running.
	 * 只表示「这个引擎**有可能**提供通道」；真正能不能用得看协商结果
	 * （ACP 的 `initialize._meta.steering.supported`），见 `steerPreempts`。
	 */
	supportsSteering?: boolean;
	/**
	 * 注入会中止当前生成周期（ACP `_session/steering` 即抢占式）。
	 * 会话据此决定「工具在飞时能不能注入」——抢占 + 在飞工具 = 工具结果永远不来。
	 */
	steerPreempts?: boolean;
	mcpTransport?: "http" | "stdio" | "none";
	/**
	 * 引擎能**直接**收宿主工具（`setInternalTools`），不经 HTTP MCP。
	 * 与 `mcpTransport: "http"` 互斥：两条通道同时开会给模型两份同名工具。
	 * 注意：不能拿 `driver.setInternalTools` 是否存在当判据——基类的可选方法是真方法，永远存在。
	 */
	inProcessTools?: boolean;
}

/**
 * Result of a mid-turn steering attempt:
 * - `injected`: the engine accepted the message into the running turn.
 * - `idle`: no running turn (or the engine could not take it right now); the
 *   caller should fall back to a normal prompt.
 * - `unsupported`: this engine/adapter has no steering channel at all.
 *
 * 三态是**结论**，不是过程：驱动内部如何探测（广告位 / `-32601` / 超时）不外泄。
 */
export type SteerOutcome = "injected" | "idle" | "unsupported";

export interface InternalMcpEndpoint {
	url: string;
	token: string;
}

export interface AgentTurnUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/** 成本读数（USD）；口径由 `costBasis` 决定，默认本回合值。 */
	costUSD?: number;
	/** `costUSD` 的口径：默认本回合值；`cumulative` = 会话累计读数（宿主取差分）。 */
	costBasis?: CostBasis;
	contextTokens?: number;
	contextWindow?: number;
}

export interface AgentTurnMeta {
	usage?: AgentTurnUsage;
	model?: string;
	/** 成本读数（USD）；不填时取 `usage.costUSD`。口径看 `usage.costBasis`。 */
	costUSD?: number;
	contextTokens?: number;
	contextWindow?: number;
}

/** One engine-side work state of a native subagent (ACP `subagent_update.state`). */
export interface AgentSubagentState {
	state: string;
	stopReason?: string;
	error?: { code?: number; message?: string };
}

/** The engine's labels and work state for one native subagent session. */
export interface AgentSubagentInfo {
	/** The child's engine-side session id; stable across delegations and replays. */
	sessionId: string;
	/** The session that announced it (the root session or another subagent). */
	parentSessionId: string;
	title?: string;
	description?: string;
	cwd?: string | null;
	state?: AgentSubagentState;
	/**
	 * What the client may send for this child (ACP `subagent_update.capabilities`).
	 * `cancel` is the only capability defined by the protocol; when it is absent the
	 * child cannot be cancelled individually.
	 */
	capabilities?: { cancel?: boolean };
	/** True while replaying history during `session/load`; the host must not treat it as live. */
	replaying?: boolean;
}

/** A `session_message` view: one entry in the transcript of the session named by its outer update. */
export interface AgentSubagentMessage {
	messageId?: string;
	senderSessionId?: string;
	recipientSessionId?: string;
	senderMessageId?: string;
	recipientMessageId?: string;
	content: unknown[];
	replaying?: boolean;
}

/**
 * The event sink for one native subagent conversation. The engine routes the child's own
 * `session/update`s here; the host builds that subagent's transcript and its own child cards.
 */
export interface AgentSubagentSink {
	onState(info: AgentSubagentInfo): void;
	onTextDelta(delta: string): void;
	onThinkingDelta(delta: string): void;
	onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void;
	onToolArgs?(callId: string, args: Record<string, unknown>): void;
	onToolUpdate?(callId: string, outputDelta: string): void;
	onToolEnd(callId: string, result: { output?: string; error?: string }): void;
	onMessage?(message: AgentSubagentMessage): void;
	/** A grandchild was announced on this subagent's session. */
	onSubagentSpawned?(info: AgentSubagentInfo): AgentSubagentSink | undefined;
}

/**
 * ACP `compaction_update`: the engine-owned compaction lifecycle. `summary` is the
 * complete user-displayable summary once the engine has one; `error` explains a
 * failure. Both are omitted when the frame does not carry them.
 */
export interface AgentCompactionUpdate {
	compactionId: string;
	status: string;
	summary?: string;
	error?: string;
}

/** ACP `compaction_summary_chunk`: one streamed block of the compaction summary. */
export interface AgentCompactionSummaryChunk {
	compactionId: string;
	text: string;
}

export interface AgentEventSink {
	onSessionStarted?(sessionId: string): void;
	onTextDelta(delta: string): void;

	onThinkingDelta(delta: string): void;

	onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void;

	/**
	 * Arguments refined after `onToolStart` already fired. ACP reports a `tool_call`
	 * before its input finishes streaming (`rawInput` starts empty) and sends the
	 * growing input in later `tool_call_update` frames; without this the UI keeps
	 * showing the empty `{}` from the first surface.
	 */
	onToolArgs?(callId: string, args: Record<string, unknown>): void;

	onToolUpdate?(callId: string, outputDelta: string): void;

	onToolEnd(callId: string, result: { output?: string; error?: string }): void;

	onAskUserQuestions?(
		questions: import("../protocol.js").UiQuestion[],
		signal: AbortSignal,
	): Promise<import("../pending-question.js").QuestionResult>;

	onTurnComplete(meta?: AgentTurnMeta): void;

	/**
	 * 回合**进行中**引擎自己上报的上下文占用（ACP `usage_update`）。
	 *
	 * `onTurnComplete` 只在回合结束时来一次 —— 一次长回合（十几个工具、几十分钟）里底栏
	 * 上下文占用会一直停在上一回合的读数，用户没法判断手动 `/compact` 有没有生效
	 * （issue #1082）。所以引擎一报就推一次，宿主只合并「已用 / 窗口」两个字段：
	 * token 与成本仍在 `onTurnComplete` 结算，不走这条通道。
	 */
	onUsageUpdate?(usage: Pick<AgentTurnUsage, "contextTokens" | "contextWindow">): void;

	/**
	 * ACP `compaction_update`: an engine-owned context compaction started, finished
	 * or failed. The host maps it to the existing compaction banner and summary card;
	 * engines that do not emit it are unaffected.
	 */
	onCompactionUpdate?(update: AgentCompactionUpdate): void;

	/** ACP `compaction_summary_chunk`: a streamed block of the compaction summary. */
	onCompactionSummaryChunk?(chunk: AgentCompactionSummaryChunk): void;

	/** The engine emitted a structured plan update (e.g. ACP `sessionUpdate: "plan"` / `"plan_update"`). */
	onPlanUpdate?(steps: import("../protocol.js").PlanStep[]): void;

	/** The engine emitted or cleared a markdown plan (e.g. Claude Code `ExitPlanMode` `plan_update`). */
	onPlanMarkdownUpdate?(markdown: string | null): void;

	onError(err: Error | string): void;

	/**
	 * A native subagent was announced on the main session (`ACP subagent_update`).
	 * The returned sink receives that child's own traffic; nested children recurse through
	 * {@link AgentSubagentSink.onSubagentSpawned}.
	 */
	onSubagentSpawned?(info: AgentSubagentInfo): AgentSubagentSink | undefined;

	/** A `session_message` view landing in the main session's transcript. */
	onSubagentMessage?(message: AgentSubagentMessage): void;

	/**
	 * A history replay (`session/load`) starts: discard the host-side child state it will rebuild.
	 * Called before the load request so replayed announcements cannot duplicate live children.
	 */
	onSubagentReset?(): void;

	/**
	 * Explicit opt-in for permission prompts. A `typeof onApprovalRequest === "function"`
	 * check is not reliable here: the session wraps the sink in a Proxy whose `get` trap
	 * returns a function for *every* key, so a sink without approval wiring would still
	 * look like it has one — the call is then silently dropped and the CLI waits forever.
	 */
	supportsApproval?: boolean;

	/**
	 * The engine asks a human to approve one tool call (Claude Code's `can_use_tool`).
	 * The host must eventually call the driver's `respondApproval`; otherwise the engine
	 * keeps waiting for the answer and the turn never finishes.
	 */
	onApprovalRequest?(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		options?: { suggestions?: unknown[]; subagentSessionId?: string; subagentTitle?: string },
	): void;
}

export interface DriverModelInfo {
	id: string;
	name: string;
	provider?: string;
	reasoning?: boolean;
	vision?: boolean;
	input?: readonly string[];
	supportedThinkingLevels?: readonly string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
	contextWindowSource?: "discovered" | "override" | "unknown";
	discoverySource?: "discovered" | "override" | "cache" | "builtin";
}

export abstract class BaseAgentDriver {
	abstract readonly id: string;
	abstract readonly name: string;
	abstract readonly capabilities: AgentCapabilities;
	/** Inline images above this size are handed to the CLI as files instead (engine API limit). */
	readonly maxInlineImageBytes?: number;
	/**
	 * `respondApproval(…, "edit", editedParams)` 真的能把改后的参数送进工具执行。
	 *
	 * 宿主据此决定审批是否带 `argsEditable`（见 `UiToolApproval.argsEditable`）。默认不给：
	 * ACP `session/request_permission` 只能回 optionId，编辑后的参数无处落地——审核了改后的
	 * 命令、引擎却按原参数执行，是最不能容忍的谎。
	 */
	readonly supportsApprovalEdit?: boolean;
	/**
	 * 引擎身份。驱动 id 与引擎目录 id 不一致时才声明（claude 驱动叫 `claude-code`：那个前缀同时也是
	 * 已落盘的模型 id 命名空间，改不得）。宿主一律读这里，不再按字面量猜。
	 */
	readonly engineId?: string;
	/** 存量模型 id 的归一化（旧版本写进设置的值）；返回原值表示无需改动。 */
	normalizeModelId?(modelId: string): string;
	/** 引擎内置的模型行：宿主据此预填模型表（canonical `<driverId>/<id>` + 裸 id 两个键）。 */
	readonly builtinModels?: ReadonlyArray<{ id: string; name: string }>;

	protected cwd: string;

	constructor(cwd: string) {
		this.cwd = cwd;
	}

	setCwd(cwd: string): void {
		this.cwd = cwd;
	}

	abstract sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void>;

	abstract abort(): Promise<void>;

	/**
	 * Cancel one engine-native subagent session without touching its siblings or the parent
	 * turn. Returns `false` when this run cannot reach the child (unsupported engine, the
	 * parent turn already ended, or the child never advertised cancel).
	 */
	async cancelSubagent?(_sessionId: string): Promise<boolean> {
		return false;
	}

	/**
	 * Replay a persisted session's native subagent history without starting a prompt turn.
	 * The sink receives `onSubagentReset` + `onSubagentSpawned` + the children's transcript
	 * traffic; the root conversation's own history is owned by the host and is not replayed.
	 * Returns `false` when the engine cannot load sessions or another run is active.
	 */
	async replaySession?(_sessionId: string, _sink: AgentEventSink): Promise<boolean> {
		return false;
	}

	abstract createSession(): Promise<string>;

	abstract resumeSession(sessionId: string): Promise<void>;

	/**
	 * Inject a follow-up into the turn that is currently running.
	 *
	 * 契约：只有**真的进入了当前这一轮**才返回 `injected`；其余一律 `idle`（调用方回落到
	 * 正常的 prompt 路径），没有通道的引擎保持默认 `unsupported` 且只报一次。
	 * 实现方**不得**在返回 `injected` 后自行改动会话转录——消息落账与消息切分由
	 * `UniversalSession` 统一做（否则同一条消息会被写两遍）。
	 */
	async steer(_prompt: string, _attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		return "unsupported";
	}

	/** 该引擎的注入是否会中止当前生成周期（默认否，抢占式引擎自行覆盖）。 */
	get steerPreempts(): boolean {
		return this.capabilities.steerPreempts ?? false;
	}

	async forkSession?(_sessionId: string, _atEntryId?: number): Promise<string> {
		return "";
	}

	async listModels?(_forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		return [];
	}

	async setModel?(_modelId: string): Promise<void> {}

	setThinkingLevel?(_level: string): void {}

	setSystemPromptAppendix?(_appendix: string): void {}

	/**
	 * 计划模式开关（宿主 → 引擎的唯一通道）。
	 *
	 * 契约：引擎收到 `true` 后必须真的拦住写操作（拦不住就应不声明这个能力）；
	 * `false` 必须完全恢复，不得残留半开状态。能力位 `planMode` 与这里是同一件事。
	 */
	setPlanMode?(_enabled: boolean): void {}

	setDelegateMode?(_enabled: boolean): void {}

	setInternalMcp?(_endpoint: InternalMcpEndpoint | null): void {}

	/**
	 * 进程内宿主工具通道（`setInternalMcp` 之外的同一种投递，换的是运输方式）：
	 * 引擎把宿主工具直接注册进自己的工具表，不经 HTTP MCP。支持它的引擎**不应**再申明
	 * `mcpTransport: "http"`——两条通道同时开会在模型上下文里出现两份同名工具。
	 *
	 * 契约：每轮投递前调用一次，`null` = 这一轮桥接关掉了，引擎必须撤下上一轮的工具（不得留旧值）。
	 * 清单本身与 HTTP 通道同源（`UniversalSession.buildInternalMcpTools()`），引擎只管装不管筛。
	 */
	setInternalTools?(_tools: readonly InternalMcpToolDef[] | null): void {}

	getSupportedThinkingLevels?(_modelId?: string): string[] {
		return [...THINKING_LEVELS];
	}

	getEngineCapabilities(): AgentEngineCapabilities {
		return {
			...DEFAULT_UNIVERSAL_CAPABILITIES,
			treeFork: this.capabilities.supportsTreeFork ?? false,
			messageEdit: this.capabilities.supportsHistoryEdit ?? false,
			toolPromptOverride: this.capabilities.supportsToolPromptOverride ?? false,
			subagents: this.capabilities.supportsSubagents ?? DEFAULT_UNIVERSAL_CAPABILITIES.subagents,
			steer: this.capabilities.supportsSteering ?? DEFAULT_UNIVERSAL_CAPABILITIES.steer,
		};
	}

	/**
	 * 引擎自己的价格计算函数：本回合读数 → 本回合成本增量（USD）。
	 *
	 * 通用底座只在这里调一次，所有引擎走同一出口。默认实现就是「引擎报什么算什么」：
	 * `costBasis` 为 `cumulative` 的读数取差分（见 `turnCostOf`）。只报 token、不报成本的
	 * 引擎覆盖这个方法，用自家价目表算（`dsh` 的 `estimateCost` 就是这种形态）。
	 */
	computeTurnCost(input: TurnCostInput): TurnCostResult {
		return turnCostOf(input);
	}

	abstract dispose(): Promise<void> | void;

	async getSlashCommands?(): Promise<SlashCommandInfo[]> {
		return [];
	}

	async execSlashCommand?(
		_name: string,
		_args: string,
		_context?: {
			emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			sink?: AgentEventSink;
		},
	): Promise<boolean> {
		return false;
	}

	async getSkills?(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return [];
	}

	/** 供设置页「系统提示词」面板实时展示默认槽位、生效全文与工具 Schema（原生引擎实现）。 */
	getPromptPreview?(): {
		promptSourceDefaults: Record<string, string>;
		effectiveSystemPrompt: string;
		toolsSchema: string;
	} | null;

	/** 宿主在设置变更或推送前同步当前客户端的实时设置快照到原生引擎驱动。 */
	applySettingsSnapshot?(settings: Record<string, unknown>): void;

	/** Permission mode surfaced in the UI (Claude Code only); undefined = driver has no such setting. */
	permissionModeOptions?(): string[];

	currentPermissionMode?(): string;

	setPermissionMode?(_mode: string): void;

	/** Answer an engine permission request. Drivers without permission plumbing return false. */
	async respondApproval(
		_requestId: string,
		_decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		return false;
	}

	/** True when `/name` must be sent to the native CLI verbatim instead of pi's slash handlers. */
	handlesNativeSlashCommand?(name: string): boolean;

	/** True once after the driver's native slash command list changed (e.g. learned from CLI init). */
	consumeSlashCommandsChanged?(): boolean;
}
