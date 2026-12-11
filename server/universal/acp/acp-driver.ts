import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEngineCapabilities, PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import {
	extractPlanStepsFromMarkdown,
	normalizeSolPlanToPlanSteps,
} from "../../../packages/keel/src/adapters/tools/plan-update.js";
import {
	BaseAgentDriver,
	type AgentEventSink,
	type AgentSubagentInfo,
	type AgentSubagentMessage,
	type AgentSubagentSink,
	type AgentTurnUsage,
	type InternalMcpEndpoint,
	type SteerOutcome,
} from "../driver-base.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { isHostOwnedSlashCommand } from "../host-slash-commands.js";
import { AcpConnection, AcpRpcError, DEFAULT_CLIENT_CAPABILITIES } from "./connection.js";
import { AcpSessionSlot, type AcpSessionOrigin, type AcpSessionReleaseReason } from "./acp-session-slot.js";
import {
	acpCompactionSummaryText,
	acpElicitationContent,
	acpUserNote,
	askAcpElicitationQuestions,
	buildAcpPromptContent,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	formatAcpQuestionAnswersText,
	handleAcpElicitationRequest,
	isAcpExitCodeOnlyOutput,
	parseAcpUsage,
	toAcpMcpServers,
} from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpCancelMode,
	AcpClientCapabilities,
	AcpContentBlock,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpPermissionRequestParams,
	AcpPromptResult,
	AcpServerRequest,
} from "./types.js";

export interface AcpLaunchSpec {
	file: string;
	args: string[];
	env?: Record<string, string | undefined>;
}

/**
 * ACP steering extension (v1). Advertised by the agent through
 * `initialize._meta.steering.supported`; the request injects the prompt into the
 * running turn instead of queuing a new `session/prompt`.
 */
const ACP_STEER_METHOD = "_session/steering";

/**
 * `session/load` 的超时。引擎要把历史逐条重放一遍，长会话用默认 30s 会假失败；
 * 实时回合与历史重放必须用同一个值，否则同一操作在不同入口一个能过、一个过不了。
 */
const SESSION_LOAD_TIMEOUT_MS = 120_000;

/**
 * 连接跨轮保活的空闲上限。
 *
 * 回合**干净收场**后连接再活这么久，下一句话不用重新起进程、`initialize`、协商会话。
 * 实测这一跳在没有复用时是 2.0–2.8s（`claude-agent-acp` v0.113，Windows）；
 * 120s 足够覆盖一次「读完回复再追问」，又不至于让每个刚聊过的对话都常驻一个适配器 + CLI 进程。
 * 超过就关：一句话都没说的对话不该占着引擎进程。
 */
const GENERATION_IDLE_MS = 120_000;

export interface AcpUpdateContext {
	readonly sessionId: string;
	readonly replaying: boolean;
	readonly sink: AgentEventSink;
}

export interface AcpRequestContext {
	readonly connection: AcpConnection;
	readonly sessionId: string;
	readonly sink: AgentEventSink;
}

interface PendingApprovalEntry {
	params: AcpPermissionRequestParams;
	resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void;
}

interface ActiveAcpRun {
	/** Connection/session/child ownership lives in the slot, not in this per-turn handle. */
	slot: AcpSessionSlot;
	done: Promise<void>;
	cancelled: boolean;
	/** 这一轮以错误收场：连接不可信，整代随之关闭（干净收场则留着给下一轮）。 */
	failed?: boolean;
	stopped?: Promise<void>;
	pendingApprovals: Map<string, PendingApprovalEntry>;
}

export interface AcpDriverBaseOptions {
	agentDir?: string;
	dataDir?: string;
}

const acpSlashCache = new Map<string, AcpAvailableCommand[]>();

function mergeAcpUsage(prev: AgentTurnUsage | undefined, next: AgentTurnUsage | undefined): AgentTurnUsage | undefined {
	if (!next) return prev;
	if (!prev) return next;
	return {
		inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
		cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
		...(prev.cacheWriteTokens || next.cacheWriteTokens
			? { cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) }
			: {}),
		outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
		...(next.contextTokens !== undefined
			? { contextTokens: next.contextTokens }
			: prev.contextTokens !== undefined
				? { contextTokens: prev.contextTokens }
				: {}),
		...(next.contextWindow !== undefined
			? { contextWindow: next.contextWindow }
			: prev.contextWindow !== undefined
				? { contextWindow: prev.contextWindow }
				: {}),
		// 成本读数是会话累计值（不是每轮增量）：取最后一条，不能相加。
		...(next.costUSD !== undefined
			? { costUSD: next.costUSD, ...(next.costBasis ? { costBasis: next.costBasis } : {}) }
			: prev.costUSD !== undefined
				? { costUSD: prev.costUSD, ...(prev.costBasis ? { costBasis: prev.costBasis } : {}) }
				: {}),
	};
}

/**
 * Merge one `subagent_update` patch into the labels/state the host already has.
 * Omitted fields preserve the previous value (ACP's patch rules); a `null` clears it.
 */
function mergeSubagentInfo(
	prev: AgentSubagentInfo | undefined,
	update: Record<string, any>,
	parentSessionId: string,
	replaying: boolean,
): AgentSubagentInfo {
	const next: AgentSubagentInfo = {
		sessionId: String(update.sessionId),
		parentSessionId,
		replaying,
	};
	if ("title" in update) next.title = typeof update.title === "string" ? update.title : undefined;
	else if (prev?.title !== undefined) next.title = prev.title;
	if ("description" in update)
		next.description = typeof update.description === "string" ? update.description : undefined;
	else if (prev?.description !== undefined) next.description = prev.description;
	if ("cwd" in update) next.cwd = typeof update.cwd === "string" ? update.cwd : null;
	else if (prev && "cwd" in prev) next.cwd = prev.cwd;
	if (update.state && typeof update.state === "object") next.state = update.state;
	else if (prev?.state) next.state = prev.state;
	// `capabilities` is replaced as a whole (never merged); omitted keeps the previous value.
	if ("capabilities" in update) {
		const caps = update.capabilities;
		const cancel = caps && typeof caps === "object" ? (caps as Record<string, unknown>).cancel : undefined;
		next.capabilities = { cancel: Boolean(cancel) };
	} else if (prev?.capabilities) {
		next.capabilities = prev.capabilities;
	}
	return next;
}

function subagentMessageFromUpdate(update: Record<string, any>, replaying: boolean): AgentSubagentMessage {
	const message: AgentSubagentMessage = {
		content: Array.isArray(update.content) ? update.content : [],
		replaying,
	};
	if (typeof update.messageId === "string") message.messageId = update.messageId;
	if (typeof update.senderSessionId === "string") message.senderSessionId = update.senderSessionId;
	if (typeof update.recipientSessionId === "string") message.recipientSessionId = update.recipientSessionId;
	if (typeof update.senderMessageId === "string") message.senderMessageId = update.senderMessageId;
	if (typeof update.recipientMessageId === "string") message.recipientMessageId = update.recipientMessageId;
	return message;
}

/**
 * 适配器广告了 `sessionCapabilities.systemPrompt` —— 按 ACP v1 schema，**广告存在即支持 `append`**
 * （`mode` 只列额外模式，`append` 没有单独条目），而且只有广告了才允许发 `systemPrompt` 参数。
 */
function supportsSessionSystemPrompt(initResult: AcpInitializeResult): boolean {
	const caps = initResult.agentCapabilities as Record<string, any> | undefined;
	const sessionCaps = caps?.sessionCapabilities ?? caps?.session_caps;
	const systemPrompt = sessionCaps?.systemPrompt;
	return Boolean(systemPrompt && typeof systemPrompt === "object");
}

/** 把宿主提示词挂到 `session/new|load|resume` 的参数上；空串不加字段（空的 `content` 会被适配器拒）。 */
function withSessionSystemPrompt(params: Record<string, unknown>, appendix: string): Record<string, unknown> {
	const text = appendix.trim();
	if (!text) return params;
	return { ...params, systemPrompt: { mode: "append", content: [{ type: "text", text }] } };
}

interface AcpToolCallTarget {
	onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void;
	onToolArgs?(callId: string, args: Record<string, unknown>): void;
	onToolUpdate?(callId: string, outputDelta: string): void;
	onToolEnd(callId: string, result: { output?: string; error?: string }): void;
}

/**
 * One `session/update` stream's destination: who listens, which session is the root, and whether
 * this frame belongs to a live turn or to a `session/load` replay. **The routing itself is one
 * implementation** (`routeSessionUpdate`) — these flags are the only sanctioned differences.
 */
interface AcpUpdateRouting {
	readonly sink: AgentEventSink;
	/** Root session id; set before `session/new|load` resolves (replayed frames need it to find the root). */
	rootSessionId(): string;
	/** `session/load` replay in flight: the root transcript/tool cards are already in the host store. */
	replaying(): boolean;
	/** This run issued `session/prompt` yet; text before that is the engine's own startup banner. */
	promptIssued(): boolean;
	/** Tool-call lifecycle for this run (live turn or replay — replays rebuild children's streamed output too). */
	readonly tools: AcpToolCallRouter;
	/** Turn usage accumulated by `usage_update`, settled when `session/prompt` returns. */
	readonly usage: {
		contextWindow?: number;
		contextUsed?: number;
		cost?: { amount?: number; currency?: string };
	};
}

/** Root-only readings of a tool call: a Task call may stand in for a native child, TodoWrite carries the plan. */
interface AcpToolCallHooks {
	bridgeTaskTool?(callId: string, toolName: string, update: Record<string, any>): boolean;
	bridgeSteps?(key: string, toolName: string, update: Record<string, any>): void;
}

/**
 * One ACP tool-call stream → one tool card, whoever is watching.
 *
 * A root turn, a native child's traffic and a `session/load` replay all see the same shapes
 * (`tool_call` → growing `tool_call_update` → `completed`/`failed`), so they share one lifecycle:
 * start on the first frame that names the call, forward only genuinely new arguments, accumulate
 * streamed output (Codex `_meta.terminal_output_delta` is a delta, and the final frame may carry
 * nothing but an exit code), settle exactly once. `trackLifecycle` is off for child traffic and for
 * root history being replayed — there the transcript is rebuilt, not followed live.
 *
 * 单源：重放不要另写一份「够用就行」的卡形态，否则源里补的每一条输出语义都得在副本里再补一次。
 */
class AcpToolCallRouter {
	private readonly started = new Set<string>();
	private readonly ended = new Set<string>();
	/** Last forwarded argument snapshot per call — ACP keeps resending the growing `rawInput`. */
	private readonly argsText = new Map<string, string>();
	private readonly names = new Map<string, string>();
	/** Accumulated streaming output, or the initial `tool_call.content` (Codex FileChangeReporter diffs). */
	private readonly outputChunks = new Map<string, string>();

	constructor(
		private readonly label: string,
		private readonly hooks: AcpToolCallHooks = {},
	) {}

	/** Tool name as the first frames declared it; later frames often omit it. */
	nameOf(key: string, update: Record<string, any>): string {
		const rawName = extractAcpToolName(update);
		if (rawName !== "tool") this.names.set(key, rawName);
		return this.names.get(key) ?? rawName;
	}

	/** Root replay drops the card but keeps the plan board fed: it reads the tool name, not the output. */
	observeName(sessionKey: string, callId: string, update: Record<string, any>): void {
		const key = `${sessionKey}:${callId}`;
		this.hooks.bridgeSteps?.(key, this.nameOf(key, update), update);
	}

	handle(
		sessionKey: string,
		kind: "tool_call" | "tool_call_update",
		update: Record<string, any>,
		targetSink: AcpToolCallTarget,
		trackLifecycle: boolean,
	): void {
		const id = String(update.toolCallId ?? "");
		if (!id) return;
		const key = `${sessionKey}:${id}`;
		const rawName = this.nameOf(key, update);
		if (trackLifecycle && this.hooks.bridgeTaskTool?.(id, rawName, update)) return;
		if (trackLifecycle) this.hooks.bridgeSteps?.(key, rawName, update);
		if (kind === "tool_call") {
			if (!trackLifecycle || !this.started.has(id)) {
				if (trackLifecycle) this.started.add(id);
				targetSink.onToolStart(id, rawName, extractAcpToolArgs(update));
			}
			const initial = extractAcpToolOutput(update, this.label);
			if (initial.output) this.outputChunks.set(key, initial.output);
			if (update.status === "completed" || update.status === "failed") {
				if (!trackLifecycle || !this.ended.has(id)) {
					if (trackLifecycle) this.ended.add(id);
					this.outputChunks.delete(key);
					this.argsText.delete(key);
					this.names.delete(key);
					targetSink.onToolEnd(id, initial);
				}
			}
			return;
		}
		if (trackLifecycle && !this.started.has(id)) {
			this.started.add(id);
			targetSink.onToolStart(id, rawName, extractAcpToolArgs(update));
		} else {
			this.forwardArgs(key, id, update, targetSink);
		}
		if (update.status === "completed" || update.status === "failed") {
			if (trackLifecycle && this.ended.has(id)) return;
			if (trackLifecycle) this.ended.add(id);
			const finalOut = extractAcpToolOutput(update, this.label);
			const accumulated = this.outputChunks.get(key);
			this.outputChunks.delete(key);
			this.argsText.delete(key);
			this.names.delete(key);
			let mergedOutput = finalOut.output;
			if (accumulated) {
				if (!mergedOutput || isAcpExitCodeOnlyOutput(update)) {
					mergedOutput = accumulated;
				} else if (update._meta?.terminal_output_delta || update._meta?.mcp_output_delta) {
					mergedOutput = accumulated + mergedOutput;
				}
			}
			targetSink.onToolEnd(id, {
				...(mergedOutput !== undefined ? { output: mergedOutput } : {}),
				...(finalOut.error !== undefined ? { error: finalOut.error } : {}),
			});
			return;
		}
		if (trackLifecycle && this.ended.has(id)) return;
		const partial = extractAcpToolOutput(update, this.label);
		if (partial.output) {
			if (update._meta?.terminal_output_delta || update._meta?.mcp_output_delta) {
				this.outputChunks.set(key, (this.outputChunks.get(key) ?? "") + partial.output);
			} else {
				this.outputChunks.set(key, partial.output);
			}
			if (typeof targetSink.onToolUpdate === "function") {
				targetSink.onToolUpdate(id, partial.output);
			}
		} else if (!trackLifecycle && typeof targetSink.onToolUpdate !== "function") {
			// Cards are created on the first frame that says anything: an update-only sink would
			// otherwise never grow a card for a call the engine only ever announces mid-stream.
			targetSink.onToolStart(id, extractAcpToolName(update), extractAcpToolArgs(update));
		}
	}

	private forwardArgs(key: string, id: string, update: Record<string, any>, targetSink: AcpToolCallTarget): void {
		if (typeof targetSink.onToolArgs !== "function") return;
		const args = extractAcpToolArgs(update);
		const text = Object.keys(args).length > 0 ? JSON.stringify(args) : "";
		if (text && this.argsText.get(key) !== text) {
			this.argsText.set(key, text);
			targetSink.onToolArgs(id, args);
		}
	}
}

/**
 * Reusable base driver for any Agent Client Protocol (ACP) compliant agent over stdio.
 * Subclasses only need to supply `id`, `name`, `capabilities`, `resolveLaunch`, and any
 * engine-specific model/thinking/extension hooks.
 */
export abstract class AcpAgentDriver extends BaseAgentDriver {
	/**
	 * 内联图片上限：`session/prompt` 的 `image` 块就是 base64 直塞 JSON-RPC 行，再交给适配器
	 * 递给模型 API。超过引擎自己的单图上限的图只能落盘给路径（`materializeUploads` 已做），
	 * 否则就是一行几十 MB 的 JSON 加一个注定被 API 拒的请求。取驱动引擎里最紧的那个口径
	 * （Claude 单图 5MB）。
	 */
	readonly maxInlineImageBytes = 5 * 1024 * 1024;

	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;

	private active?: ActiveAcpRun;
	/** Connection/session/child ownership for the current (and next) ACP connection. */
	private readonly slot = new AcpSessionSlot();
	/**
	 * 这一代协商出来的事实（`initialize` 广告 + 会话响应）。
	 * 跨轮复用时靠它重现“不重开会话”的那部分：模型/权限档要靠 `configureSession` 重新落一次，
	 * 系统提示词通道要看广告。一代结束就清空（`closeGeneration`）。
	 */
	private generation: {
		initResult: AcpInitializeResult;
		sessionResult: Record<string, any>;
		viaSessionSystemPrompt: boolean;
	} | null = null;
	/** 空闲保活计时器：干净收场后 arm，下一轮开始时 clear（见 `GENERATION_IDLE_MS`）。 */
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	/** 这一代还欠一次 per-generation 清理（`afterRunCleanup`）；关代时只能跑一次。 */
	private needsRunCleanup = false;
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;
	/**
	 * `session/load` 支持性：`undefined` 未知 / `true` 可用 / `false` 已证明不可用。
	 *
	 * 单向（与 steering 同一口径）：广告缺失、运行期 `-32601`、或任何一次 load 失败都可以把它降为
	 * `false`，但没有任何路径能把它升回来。实时回合与历史重放读同一份，别各推一遍。
	 */
	private loadSupported: boolean | undefined;
	/**
	 * 停止请求落在「本代还没登记 run」的窗口里（等上一轮连接关闭、解析/自动安装适配器）时的落点。
	 *
	 * 入口清零、每个 await 之后重新检查；最后一次检查到 `this.active = run` 之间没有 await，
	 * 所以那一小段不需要再防一次。没有它，用户点了停止之后引擎照样会起进程把工具跑完。
	 */
	private abortRequested = false;
	private approvalSeq = 0;
	/**
	 * 单源三态：`unknown`（还没协商）/ `supported` / `unsupported`。
	 *
	 * 判定优先级只有一条：`initialize._meta.steering.supported` 是权威广告；运行期
	 * `-32601` 可以把它降为 `unsupported`（老适配器），但**没有任何路径**能把它升回来——
	 * 升回来只会让用户反复点到一个已知不存在的通道。
	 */
	private steeringState: "unknown" | "supported" | "unsupported" = "unknown";

	constructor(
		cwd: string,
		protected readonly baseOptions: AcpDriverBaseOptions = {},
	) {
		super(cwd);
	}

	/** Subclass must return the command & argv to spawn the ACP stdio server. */
	protected abstract resolveLaunch(cwd: string): AcpLaunchSpec;

	/** Optional async variant used by `sendPrompt`/`forkSession` when a subclass supports auto-installing missing adapters. */
	protected resolveLaunchAsync?(cwd: string): Promise<AcpLaunchSpec>;

	/** Human-readable label used in connection error messages. Defaults to `${this.name} ACP`. */
	protected get acpLabel(): string {
		return `${this.name} ACP`;
	}

	/**
	 * `session/cancel` 的发送形态。ACP 规定它是 **notification**（`@agentclientprotocol/sdk` 的
	 * v1 bindings 里就是 `notificationSpec`）：发成 request 时适配器按请求查表查不到，直接回
	 * `-32601` —— 子会话取消实际上什么都没发出去，停止也只能靠 SIGTERM 兜。
	 * `"request"` 只留给不按规范、只认 request 的手写适配器覆盖。
	 */
	protected get cancelMode(): AcpCancelMode {
		return "notification";
	}

	/**
	 * `usage_update.size` 对当前模型是否可信。
	 *
	 * 适配器认识这个模型时 `size` 是真值；不认识时只能报兜底猜测值（claude 适配器对未知 id
	 * 一律报 1M）。不可信时不把 `size` 当窗口：底栏宁可显示「未知」，也不要一个假的分母。
	 */
	protected get contextWindowTrusted(): boolean {
		return true;
	}

	/**
	 * 适配器报的 `inputTokens` 是否已包含缓存计数（默认 true，见 `parseAcpUsage`）。
	 * 已包含的需要减一次才是不含缓存的净输入；已减过的再减就会少算。
	 */
	protected get acpUsageInputIncludesCache(): boolean {
		return true;
	}

	/**
	 * 客户端能力的**唯一**组装点。
	 *
	 * 声明在 `capabilities` 里的事实自动进 `initialize`（目前是 ACP 原生子会话 RFD）。同一件事
	 * 不许「在 capabilities 里声明一遍、在 getInitializeOptions 里再手写一遍」：漏一处不会报错，
	 * 只会让适配器悄悄退回 legacy 形态（子代理没有子会话行、审批/问卷通道缺席），从现象很难倒推。
	 */
	protected getClientCapabilities(): AcpClientCapabilities {
		return {
			...DEFAULT_CLIENT_CAPABILITIES,
			...(this.capabilities.supportsSubagents ? { subagents: {} } : {}),
		};
	}

	/** Override to customize ACP `initialize` (extra client capabilities, client info, timeout). */
	protected getInitializeOptions(): AcpInitializeOptions {
		return { clientCapabilities: this.getClientCapabilities() };
	}

	/** Override to customize the model id reported in `onTurnComplete`. */
	protected getCurrentModel(): string | undefined {
		return undefined;
	}

	/** Override to customize MCP server list sent to `session/new` / `session/load`. */
	protected getMcpServers(cwd: string): AcpMcpServer[] {
		const servers = withInternalMcpServer(
			collectEnabledMcpServers({
				cwd,
				agentDir: this.baseOptions.agentDir,
				dataDir: this.baseOptions.dataDir,
			}),
			this.internalMcp,
		);
		return toAcpMcpServers(servers);
	}

	/**
	 * 丢弃适配器明确广告「不支持」的传输形态的 MCP 服务器。
	 *
	 * ACP 的 `agentCapabilities.mcpCapabilities` 是**唯一**的运行时事实：广告双 `false` 的适配器会把
	 * `mcpServers` 整份丢掉（`pi-acp` 就是这样），那我们的内部工具桥就是「看起来配好了、其实不存在」。
	 * 广告缺省不算拒绝 —— 多数适配器今天根本不报这一项，按原样传。
	 */
	protected mcpServersForAgent(servers: AcpMcpServer[], initResult: AcpInitializeResult): AcpMcpServer[] {
		const caps = initResult.agentCapabilities?.mcpCapabilities;
		if (!caps) return servers;
		const httpOk = caps.http === true;
		const sseOk = caps.sse === true;
		if (httpOk || sseOk) return servers;
		return [];
	}

	/** Override to attach extra fields (e.g. `_meta`) to `session/new` / `session/load` params. */
	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}

	/** Hook called after `initialize` and before `session/new`, `session/load`, or `session/fork`. */
	protected async beforeSessionOpen(_connection: AcpConnection, _initResult: AcpInitializeResult): Promise<void> {}

	/** Hook called after `initialize` and `session/new` or `session/load` succeed. */
	protected onSessionInitialized(_initResult: AcpInitializeResult, _sessionResult: Record<string, any>): void {}

	/**
	 * Async hook called after `session/new` or `session/load` and before `session/prompt`.
	 * Subclasses can apply session-level model/mode/config options via `trySetSessionModel`,
	 * `trySetSessionMode`, or `trySetConfigOption`.
	 */
	protected async configureSession(
		_connection: AcpConnection,
		_sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {}

	/** Best-effort `session/set_model`; ignores unsupported method (-32601) or unknown model (-32602). */
	protected async trySetSessionModel(connection: AcpConnection, sessionId: string, modelId: string): Promise<void> {
		if (!sessionId || !modelId || modelId === "default") return;
		try {
			await connection.request("session/set_model", { sessionId, modelId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/** Best-effort `session/set_mode`; ignores unsupported method (-32601) or unknown mode (-32602). */
	protected async trySetSessionMode(connection: AcpConnection, sessionId: string, modeId: string): Promise<void> {
		if (!sessionId || !modeId) return;
		try {
			await connection.request("session/set_mode", { sessionId, modeId }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/** Best-effort `session/set_config_option`; ignores unsupported method (-32601) or unknown option (-32602). */
	protected async trySetConfigOption(
		connection: AcpConnection,
		sessionId: string,
		configId: string,
		value: unknown,
	): Promise<void> {
		if (!sessionId || !configId || value === undefined) return;
		try {
			await connection.request("session/set_config_option", { sessionId, configId, value }, 10_000);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw error;
		}
	}

	/**
	 * Optional hook for engines (such as OpenCode ACP) that report subagent delegations
	 * as `task` `tool_call` / `tool_call_update` frames rather than ACP `subagent_update`.
	 */
	protected get bridgeTaskToolToSubagent(): boolean {
		return false;
	}

	/** Optional hook for engine-specific `session/update` variants. */
	protected onCustomUpdate(_update: Record<string, any>, _ctx: AcpUpdateContext): void {}

	/**
	 * Optional hook for engine text that arrives **before** this run's first `session/prompt`.
	 *
	 * ACP 里「agent 说的话」只能是本报文引起的回答，开题前就到的 `agent_message_chunk` 是适配器
	 * 自带的启动信息（`pi-acp` 的 `pi vX / ## Context / ## Skills` 横幅就是这样发的，那是给 Zed 的
	 * 欢迎语）。它不进 transcript（否则会粘在第一条回复前面），需要展示就覆写这里自己接。
	 */
	protected onPreludeText(_text: string): void {}

	/**
	 * Optional hook for non-standard server->client JSON-RPC requests (e.g. `fs/*`, `terminal/*`).
	 * Return `{ handled: true, result }` if handled, or `{ handled: false }` to reject as unsupported.
	 */
	protected async onCustomRequest(
		_request: AcpServerRequest,
		_ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		return { handled: false };
	}

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}

	/**
	 * Forks an existing ACP session via `session/fork` when the agent advertises
	 * `agentCapabilities.sessionCapabilities.fork`. Returns `""` when unsupported so the
	 * universal session layer can fall back to context-rebuilt branching.
	 */
	override async forkSession(sessionId: string): Promise<string> {
		// 回合在跑时不做引擎侧分叉：那会在同一个会话文件上并行起第二个适配器进程。
		// 返回 "" 就会回落到宿主侧的上下文重建分叉，结果一样而不会两边抢写。
		if (!sessionId || this.disposed || this.active) return "";
		const cwd = this.cwd;
		let launch: AcpLaunchSpec;
		try {
			launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		} catch {
			return "";
		}
		const spawned = spawnChildPiped({
			cmd: launch.file,
			args: launch.args,
			cwd,
			...(launch.env ? { env: launch.env } : {}),
		});
		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			() => {},
			async (request) => {
				throw new AcpRpcError(`Unsupported ${this.acpLabel} request during fork: ${request.method}`, -32601);
			},
		);
		try {
			const initResult = await connection.initialize(this.getInitializeOptions());
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			if (!sessionCaps?.fork) return "";
			const mcpServers = this.mcpServersForAgent(this.getMcpServers(cwd), initResult);
			const sessionParams = this.getSessionParams(cwd, mcpServers);
			const forked = await connection.request<{ sessionId?: string }>(
				"session/fork",
				{ ...sessionParams, sessionId },
				15_000,
			);
			return typeof forked?.sessionId === "string" ? forked.sessionId : "";
		} catch {
			return "";
		} finally {
			await connection.stop();
		}
	}

	getActiveSessionId(): string {
		return this.sessionId;
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}

	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}

	protected getDefaultNativeSlashCommands(): AcpAvailableCommand[] {
		return [];
	}

	private slashCacheKey(): string | null {
		return this.baseOptions.dataDir ? `${this.baseOptions.dataDir}::${this.id}` : null;
	}

	private slashCacheFile(): string | null {
		return this.baseOptions.dataDir ? join(this.baseOptions.dataDir, `acp-commands-${this.id}.json`) : null;
	}

	private resolveNativeSlashCommands(): AcpAvailableCommand[] {
		if (this.nativeSlashCommands.length > 0) return this.nativeSlashCommands;
		const key = this.slashCacheKey();
		if (key) {
			const mem = acpSlashCache.get(key);
			if (mem && mem.length > 0) return mem;
			const file = this.slashCacheFile();
			if (file) {
				try {
					const parsed = JSON.parse(readFileSync(file, "utf8"));
					if (Array.isArray(parsed) && parsed.length > 0) {
						const valid = parsed.filter(
							(c: any): c is AcpAvailableCommand => c && typeof c.name === "string" && c.name.trim().length > 0,
						);
						if (valid.length > 0) {
							acpSlashCache.set(key, valid);
							return valid;
						}
					}
				} catch {}
			}
		}
		return this.getDefaultNativeSlashCommands();
	}

	private updateNativeSlashCommands(rawCommands: unknown[]): void {
		const next: AcpAvailableCommand[] = rawCommands
			.filter((command: any) => typeof command?.name === "string" && command.name.trim())
			.map((command: any) => ({
				name: String(command.name),
				...(typeof command.description === "string" ? { description: command.description } : {}),
				...(command.input && typeof command.input === "object" ? { input: command.input } : {}),
			}));
		this.nativeSlashCommands = next;
		this.slashCommandsChanged = true;
		const key = this.slashCacheKey();
		const file = this.slashCacheFile();
		if (key && file) {
			acpSlashCache.set(key, next);
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify(next), "utf8");
			} catch {}
		}
	}

	async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return this.resolveNativeSlashCommands()
			.filter((cmd) => !isHostOwnedSlashCommand(cmd.name))
			.map((cmd) => {
				const bare = cmd.name.replace(/^\//, "");
				const hint = typeof cmd.input?.hint === "string" ? cmd.input.hint.trim() : "";
				return {
					name: bare,
					description: cmd.description || bare,
					...(hint ? { argumentHint: hint } : {}),
					source: "builtin" as const,
				};
			});
	}

	handlesNativeSlashCommand(name: string): boolean {
		const bare = name.replace(/^\//, "");
		if (isHostOwnedSlashCommand(bare)) return false;
		return this.resolveNativeSlashCommands().some((cmd) => cmd.name.replace(/^\//, "") === bare);
	}

	consumeSlashCommandsChanged(): boolean {
		const changed = this.slashCommandsChanged;
		this.slashCommandsChanged = false;
		return changed;
	}

	override async respondApproval(requestId: string, decision: "approve" | "edit" | "deny"): Promise<boolean> {
		const run = this.active;
		if (!run) return false;
		const entry = run.pendingApprovals.get(requestId);
		if (!entry) return false;
		run.pendingApprovals.delete(requestId);
		entry.resolve(decision);
		return true;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error(`${this.name} driver disposed`);
		if (this.active) throw new Error(`${this.name} is already running`);
		// 新的一次呈报：上一代遗留的停止请求只属于它自己，不能连坐这一代。
		this.abortRequested = false;
		this.clearIdleRelease();
		// The previous turn may still be closing (an aborted/errored turn retires the whole
		// generation). The slot owns it: wait for the close instead of racing `beginOpen()`.
		// No barrier = nothing closing, and the spawn below stays synchronous.
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		// 等上一轮收场可能要几秒（连接 stop 有 grace）。等待期间来的停止请求必须在**起进程之前**生效，
		// 否则这一代会拿着已被丢弃的 prompt 一路跑到工具执行完。
		if (this.stoppedBeforeStart(sink)) return;

		const cwd = this.cwd;
		// 上一轮干净收场的话，这一代还活着：直接接着说，不起进程、不重放历史；
		// 复用路径什么都不做，连接与槽留在 `idle`（`beginPrompt()` 统一在 prompt 循环前调）。
		// 活儿的判据只有 `slot.state === "idle"` + 同一个会话 id（唯一状态位在槽里，不复写一份）。
		const reused = this.reusableConnection();
		let spawned: ReturnType<typeof spawnChildPiped> | null = null;
		if (!reused) {
			// 上一代还在 idle 但不可复用（换了对话的 sessionId、或进程在空闲期死了）：先收干净再开新的。
			if (this.slot.state !== "closed") await this.closeGeneration("superseded");
			// 首次缺适配器时这里是 `npm i -g`（最长 180s），同样要能被停止。
			const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
			if (this.stoppedBeforeStart(sink)) return;
			// 先占住这一代再起进程：反过来的话，等适配器解析/安装的窗口里历史重放把槽拿走时，
			// `beginOpen()` 会在 `spawn` 之后抛错，刚起的子进程没人收（stdin 不关，永不退出）。
			if (!this.claimGeneration("fresh")) throw new Error(`${this.name} is already running`);
			try {
				spawned = spawnChildPiped({
					cmd: launch.file,
					args: launch.args,
					cwd,
					...(launch.env ? { env: launch.env } : {}),
				});
			} catch (error) {
				await this.slot.release("superseded", async () => {});
				throw error;
			}
			// 这一代欠一次 per-generation 清理（codex 的 model-rewrite 代理就在这层）。
			this.needsRunCleanup = true;
		}

		let finish!: () => void;
		const run: ActiveAcpRun = {
			slot: this.slot,
			cancelled: false,
			pendingApprovals: new Map(),
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		let replaying = false;
		let promptInFlight = false;
		/** 本 run 发出过 `session/prompt` 没有：在此之前到达的 agent 文本都是引擎的启动信息。 */
		let promptIssued = false;
		let usage: AgentTurnUsage | undefined;
		/**
		 * `usage_update` 填、`session/prompt` 返回时结算的累积量：
		 * `used` = 最近一次 API 调用的 prompt+output（真实上下文占用），`cost` = 会话累计成本读数（宿主取差分）。
		 *
		 * 路由（`routeSessionUpdate`）与结算共用这一份，别在两边各留一套变量。
		 */
		const usageAccumulator: AcpUpdateRouting["usage"] = {};
		const bridgedTaskCalls = new Map<
			string,
			{
				subagentSessionId: string;
				childSink: AgentSubagentSink;
				info: AgentSubagentInfo;
				promptSent: boolean;
				lastOutput: string;
			}
		>();
		const isTaskTool = (name: string): boolean => /(?:^|[:/_])task$/i.test(name);
		const maybeBridgeTaskTool = (id: string, rawName: string, update: Record<string, any>): boolean => {
			if (!this.bridgeTaskToolToSubagent) return false;
			if (!bridgedTaskCalls.has(id) && !isTaskTool(rawName)) return false;
			const args = extractAcpToolArgs(update);
			const desc =
				typeof args.description === "string" && args.description.trim()
					? args.description.trim()
					: typeof update.title === "string" && update.title.trim() && update.title.trim() !== "task"
						? update.title.trim()
						: undefined;
			const role =
				typeof args.subagent_type === "string" && args.subagent_type.trim() ? args.subagent_type.trim() : undefined;
			const promptText = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
			let entry = bridgedTaskCalls.get(id);
			if (!entry) {
				const subagentSessionId = `task:${id}`;
				const info: AgentSubagentInfo = {
					sessionId: subagentSessionId,
					parentSessionId: run.slot.sessionId,
					title: desc ?? (role ? `Subagent (${role})` : "Subagent"),
					...(role ? { description: role } : {}),
					state: { state: "running" },
					replaying,
				};
				const childSink = sink.onSubagentSpawned?.(info);
				if (!childSink) return false;
				entry = { subagentSessionId, childSink, info, promptSent: false, lastOutput: "" };
				bridgedTaskCalls.set(id, entry);
				childSink.onState(info);
			} else {
				const nextTitle = desc ?? entry.info.title;
				const nextDesc = role ?? entry.info.description;
				if (nextTitle !== entry.info.title || nextDesc !== entry.info.description) {
					entry.info = {
						...entry.info,
						title: nextTitle,
						...(nextDesc ? { description: nextDesc } : {}),
					};
					entry.childSink.onState(entry.info);
				}
			}
			if (promptText && !entry.promptSent) {
				entry.promptSent = true;
				const promptMsg: AgentSubagentMessage = {
					senderSessionId: run.slot.sessionId,
					recipientSessionId: entry.subagentSessionId,
					content: [{ type: "text", text: promptText }],
					replaying,
				};
				sink.onSubagentMessage?.(promptMsg);
				entry.childSink.onMessage?.({
					senderSessionId: run.slot.sessionId,
					recipientSessionId: entry.subagentSessionId,
					content: [{ type: "text", text: promptText }],
					replaying,
				});
			}
			const out = extractAcpToolOutput(update, this.name);
			if (out.output && out.output !== entry.lastOutput) {
				const delta = out.output.startsWith(entry.lastOutput) ? out.output.slice(entry.lastOutput.length) : out.output;
				entry.lastOutput = out.output;
				if (delta && !replaying) entry.childSink.onTextDelta(delta);
			}
			if (update.status === "completed" || update.status === "failed") {
				const terminalState = update.status === "failed" ? "failed" : "completed";
				entry.info = {
					...entry.info,
					state: {
						state: terminalState,
						...(out.error ? { error: { message: out.error } } : {}),
					},
				};
				entry.childSink.onState(entry.info);
				const summary = out.error ?? out.output ?? "";
				if (summary) {
					sink.onSubagentMessage?.({
						senderSessionId: entry.subagentSessionId,
						recipientSessionId: run.slot.sessionId,
						content: [{ type: "text", text: summary }],
						replaying,
					});
				}
				bridgedTaskCalls.delete(id);
			}
			return true;
		};
		const isUpdateStepsTool = (name: string): boolean => /(?:^|[:/_])update_steps$/i.test(name);
		const isTodoWriteTool = (name: string): boolean => /(?:^|[:/_])todo_?write$/i.test(name);
		const bridgeSteps = (key: string, name: string, update: Record<string, any>) => {
			if (isUpdateStepsTool(name)) {
				const args = extractAcpToolArgs(update);
				if (Array.isArray(args.steps)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.steps).steps);
				}
				return;
			}
			if (isTodoWriteTool(name)) {
				const args = extractAcpToolArgs(update);
				if (Array.isArray(args.todos)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(args.todos).steps);
				}
			}
		};
		// 根回合、子会话流量、历史重放共用同一条工具卡生命周期（AcpToolCallRouter）。
		const tools = new AcpToolCallRouter(this.name, {
			bridgeTaskTool: (id, toolName, update) => maybeBridgeTaskTool(id, toolName, update),
			bridgeSteps,
		});

		const pendingAsyncElicitations = new Set<Promise<{ replyText: string | null }>>();
		const slot = this.slot;
		slot.sessionId ||= this.sessionId;

		const finishTurn = (error?: Error) => {
			if (settled) return;
			settled = true;
			slot.endPrompt();
			// 只有「这一代要走了」才封口：封口会把下一轮拦在 `closeBarrier()` 上等一次关闭。
			// 干净收场不关连接（下一轮直接复用），所以也不能封。
			if (run.cancelled || error) {
				run.failed = Boolean(error);
				slot.seal();
			}
			if (this.active === run) this.active = undefined;
			try {
				if (run.cancelled) return;
				if (error) {
					sink.onError(error);
					return;
				}
				const model = this.getCurrentModel();
				sink.onTurnComplete({ ...(usage ? { usage } : {}), ...(model !== undefined ? { model } : {}) });
			} finally {
				// 收场只能在这里保证：宿主 sink（finalizeTurn 里的落盘 / 快照 / onRunEvent）抛错时
				// `run.done` 仍必须 resolve。否则 `stopRun` 的关闭回调永远等不到它，槽卡在 sealed，
				// 之后每一轮都堵在 `closeBarrier()`，连接与子进程也收不掉。
				finish();
			}
		};

		const handlePermissionRequest = async (params: AcpPermissionRequestParams): Promise<unknown> => {
			if (!sink.supportsApproval || typeof sink.onApprovalRequest !== "function") {
				return formatAcpPermissionResponse(params, "cancel");
			}
			const controller = run.slot.connection!.createQuestionController();
			if (controller.signal.aborted) {
				run.slot.connection!.finishQuestionController(controller);
				return formatAcpPermissionResponse(params, "cancel");
			}
			const requestId = `acp-perm-${++this.approvalSeq}`;
			const toolCall = params.toolCall ?? {};
			const toolName = extractAcpToolName(toolCall);
			const toolArgs = extractAcpToolArgs(toolCall);
			const childSessionId =
				typeof params.sessionId === "string" && params.sessionId !== run.slot.sessionId ? params.sessionId : undefined;
			const childInfo = childSessionId ? slot.subagentInfo.get(childSessionId) : undefined;
			const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
				const done = (value: "approve" | "edit" | "deny" | "cancel") => {
					controller.signal.removeEventListener("abort", onAbort);
					run.pendingApprovals.delete(requestId);
					resolve(value);
				};
				const onAbort = () => done("cancel");
				controller.signal.addEventListener("abort", onAbort, { once: true });
				run.pendingApprovals.set(requestId, { params, resolve: done });
				sink.onApprovalRequest!(requestId, toolName, toolArgs, {
					...(Array.isArray(params.options) ? { suggestions: params.options } : {}),
					...(childSessionId
						? {
								subagentSessionId: childSessionId,
								...(childInfo?.title || childInfo?.description
									? { subagentTitle: childInfo.title ?? childInfo.description }
									: {}),
							}
						: {}),
				});
			});
			run.slot.connection!.finishQuestionController(controller);
			return formatAcpPermissionResponse(params, decision);
		};

		const handleRequest = async (request: AcpServerRequest): Promise<unknown> => {
			if (request.method === "elicitation/create") {
				const isAsync = request.params?._meta?.codex?.delivery === "async";
				const controller = run.slot.connection!.createQuestionController();
				if (!isAsync) {
					try {
						return await handleAcpElicitationRequest(request.params, sink, controller);
					} finally {
						run.slot.connection!.finishQuestionController(controller);
					}
				}
				let resolveOutcome!: (outcome: { replyText: string | null }) => void;
				const pending = new Promise<{ replyText: string | null }>((resolve) => {
					resolveOutcome = resolve;
				});
				pendingAsyncElicitations.add(pending);
				try {
					const { questions, schema, result } = await askAcpElicitationQuestions(request.params, sink, controller);
					// 带附言的驳回不是「取消」：ACP 只在 accept 上读 content，走 cancel 就等于把附言丢掉。
					// 无附言的取消 / 超时 / abort 保持原样。
					if (!acpUserNote(result) && (result === null || (typeof result === "object" && !Array.isArray(result)))) {
						resolveOutcome({ replyText: null });
						return { action: "cancel" };
					}
					if (promptInFlight) {
						resolveOutcome({ replyText: null });
						return { action: "accept", content: acpElicitationContent(questions, schema, result) };
					}
					const replyText = formatAcpQuestionAnswersText(questions, result).trim();
					resolveOutcome({ replyText: replyText || null });
					// The original `session/prompt` already returned; cancel the async elicitation so the
					// adapter does not launch an untracked background steering turn, and let our prompt loop
					// send the follow-up `session/prompt` on this connection instead.
					return { action: "cancel" };
				} finally {
					pendingAsyncElicitations.delete(pending);
					run.slot.connection!.finishQuestionController(controller);
				}
			}
			if (request.method === "session/request_permission") {
				return handlePermissionRequest(request.params as AcpPermissionRequestParams);
			}
			const custom = await this.onCustomRequest(request, {
				connection: run.slot.connection!,
				sessionId: run.slot.sessionId,
				sink,
			});
			if (custom.handled) return custom.result;
			throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
		};

		/** 本回合已经收到过任何 `session/update`：判「换一代重发是否安全」的唯一依据。 */
		let sawUpdate = false;
		const onNotification = ({ method, params }: { method: string; params: any }) => {
			if (run.cancelled || settled || method !== "session/update") return;
			sawUpdate = true;
			this.routeSessionUpdate(params, {
				sink,
				rootSessionId: () => run.slot.sessionId,
				replaying: () => replaying,
				promptIssued: () => promptIssued,
				tools,
				usage: usageAccumulator,
			});
		};
		// 复用时这里就是上一代那条活连接；新建时是刚 spawn 的那条（随后 attach）。
		let connection =
			this.slot.connection ?? new AcpConnection(spawned!.child, spawned!, this.acpLabel, onNotification, handleRequest);
		// 连接跨轮保活，“谁在听”每轮重绑：旧一轮的 sink 收场后不准再收到任何一帧。
		connection.rebind(onNotification, handleRequest);
		if (!reused) run.slot.attachConnection(connection);

		try {
			if (!reused)
				await this.openGeneration(connection, sink, (value) => {
					replaying = value;
				});
			const generation = this.generation;
			if (!generation) throw new Error(`${this.acpLabel} generation closed before the prompt`);
			// 每轮都过一遍：模型/权限档/思考档可能在两轮之间被改过，而复用的连接不会重开会话。
			await this.configureSession(connection, run.slot.sessionId, generation.initResult, generation.sessionResult);

			// 附录只在引擎会话**没有历史**时才有意义：「这一轮刚开了个新会话」才需要补发。
			// 判据不能只看 `slot.origin`：复用的连接里 `origin` 还是上一轮那个 `fresh`，但引擎早就
			// 有这一整个对话的历史了。
			const openedFresh = !reused && slot.origin === "fresh";
			let nextPromptContent: AcpContentBlock[] | null = buildAcpPromptContent(prompt, attachments, {
				systemPromptAppendix: generation.viaSessionSystemPrompt ? "" : this.systemPromptAppendix,
				hasExistingSession: !openedFresh,
				driverLabel: this.name,
			});
			let lastStopReason: string | undefined;
			let retried = false;
			slot.beginPrompt();
			while (nextPromptContent && !run.cancelled && !settled) {
				promptInFlight = true;
				promptIssued = true;
				let promptResult: AcpPromptResult;
				try {
					promptResult =
						(await connection.request<AcpPromptResult>(
							"session/prompt",
							{ sessionId: run.slot.sessionId, prompt: nextPromptContent },
							0,
						)) ?? {};
				} catch (error) {
					// 复用的连接可能在空闲期死掉（适配器还在、它下面的 CLI 退出 / 会话被清）：
					// `session/prompt` 会立刻失败。这一轮一个 update 都没产出，意味着 prompt 根本没进去，
					// 所以退掉这一代重发一次是安全的——不重发的话用户拿到一条自己修不好的错误。
					// 参数错 / 方法不存在是确定性失败，原样上抛，不拿重试掩盖。
					const retryable =
						reused &&
						!retried &&
						!sawUpdate &&
						!run.cancelled &&
						!settled &&
						!(error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602));
					if (!retryable) throw error;
					retried = true;
					// 新一代还没发过 prompt：启动横幅仍按「开题前」处理。
					promptIssued = false;
					connection = await this.replaceGeneration(
						{ onNotification, onRequest: handleRequest },
						(value) => {
							replaying = value;
						},
						sink,
					);
					slot.beginPrompt();
					continue;
				} finally {
					promptInFlight = false;
				}
				lastStopReason = promptResult.stopReason;
				usage = mergeAcpUsage(
					usage,
					parseAcpUsage(promptResult.usage, {
						contextWindow: usageAccumulator.contextWindow,
						contextUsed: usageAccumulator.contextUsed,
						cost: usageAccumulator.cost,
						inputIncludesCache: this.acpUsageInputIncludesCache,
					}),
				);
				nextPromptContent = null;
				if (run.cancelled || promptResult.stopReason === "cancelled") break;
				if (pendingAsyncElicitations.size > 0) {
					const outcomes = await Promise.all(Array.from(pendingAsyncElicitations));
					const replies = outcomes.map((entry) => entry.replyText).filter((text): text is string => Boolean(text));
					if (replies.length > 0 && !run.cancelled) {
						nextPromptContent = [{ type: "text", text: replies.join("\n\n") }];
					}
				}
			}
			if (lastStopReason === "cancelled" && !run.cancelled) {
				finishTurn(new Error(`${this.name} turn cancelled`));
			} else {
				finishTurn();
			}
		} catch (error) {
			finishTurn(error instanceof Error ? error : new Error(String(error)));
		} finally {
			await this.stopRun(run);
		}
	}

	/**
	 * 打开这一代：`initialize` → 会话协商（load / resume / new）→ 槽进 `idle`。
	 *
	 * 只在没有可复用连接时调用：会话协商是“一代一次”的事实，不是“一轮一次”。
	 * `setReplaying` 把 load 的重放窗口交给本轮路由（重放帧不落根转录）。
	 */
	private async openGeneration(
		connection: AcpConnection,
		sink: AgentEventSink,
		setReplaying: (value: boolean) => void,
	): Promise<void> {
		const slot = this.slot;
		const cwd = this.cwd;
		const initResult = await connection.initialize(this.getInitializeOptions());
		this.noteSteeringSupport(initResult);
		await this.beforeSessionOpen(connection, initResult);
		const mcpServers = this.mcpServersForAgent(this.getMcpServers(cwd), initResult);
		// 适配器广告了会话级系统提示词通道时，宿主提示词走系统位（`append`），不再拼进第一条用户消息：
		// 拼进用户消息会变成会话标题，并且在 load 降到 session/new 时被塞进对话中间。
		// 没广告的适配器照旧走 turn-prefix（`buildAcpPromptContent`），行为不变。
		const viaSessionSystemPrompt = Boolean(this.systemPromptAppendix.trim()) && supportsSessionSystemPrompt(initResult);
		const sessionParams = withSessionSystemPrompt(
			this.getSessionParams(cwd, mcpServers),
			viaSessionSystemPrompt ? this.systemPromptAppendix : "",
		);
		const caps = initResult.agentCapabilities;
		const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
		const canLoadSession =
			this.loadSupported === false
				? false
				: caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
		const canResumeSession = Boolean(sessionCaps?.resume);
		// A new engine session or a load both discard the host-side child state: the load
		// replays children parent-first, and a new session has none.
		sink.onSubagentReset?.();
		let sessionResult: Record<string, any> | undefined;
		if (this.sessionId && canLoadSession) {
			slot.origin = "replayed";
			setReplaying(true);
			try {
				sessionResult = (await connection.request(
					"session/load",
					{ ...sessionParams, sessionId: this.sessionId },
					SESSION_LOAD_TIMEOUT_MS,
				)) ?? { sessionId: this.sessionId };
			} catch (err) {
				// 任何失败都回落，不是只有 `-32601`：适配器升级、会话文件被清、换机恢复都会让存量
				// `sessionId` 失效，一次失败就让这个对话永久不可用是不能接受的。
				// 只有「方法不存在」是二进制级事实，记下来供后续回合与重放复用（单向）。
				if (err instanceof AcpRpcError && err.code === -32601) this.loadSupported = false;
				// 失败的 load 可能已经重放过一部分子行；降级到新建前先把宿主侧清干净。
				sink.onSubagentReset?.();
			} finally {
				setReplaying(false);
			}
		}
		if (!sessionResult && this.sessionId && canResumeSession) {
			slot.origin = "reused";
			try {
				sessionResult = (await connection.request("session/resume", {
					...sessionParams,
					sessionId: this.sessionId,
				})) ?? { sessionId: this.sessionId };
			} catch {
				// resume 也失效：降到 session/new，绝不让一轮卡在「引擎会话已经不存在」。
				sessionResult = undefined;
			}
		}
		if (!sessionResult) {
			slot.origin = "fresh";
			const created = (await connection.request<Record<string, any>>("session/new", sessionParams)) ?? {};
			// `sessionId` 是协议必填：缺了就只能沿用上一代（可能已失效）的 id，prompt 会打进一个
			// 不存在的会话，错误还要拖到下一轮才以别的形态冒出来。
			if (typeof created.sessionId !== "string" || !created.sessionId) {
				throw new Error(`${this.acpLabel} session/new returned no sessionId`);
			}
			sessionResult = created;
		}
		slot.sessionId = String(sessionResult.sessionId ?? slot.sessionId);
		this.noteSession(slot.sessionId, sink);
		slot.opened(slot.sessionId);
		this.generation = { initResult, sessionResult, viaSessionSystemPrompt };
		this.onSessionInitialized(initResult, sessionResult);
	}

	/** 会话 id 只在这里落到 `this.sessionId`（跨轮存续）+ 槽（当前代）+ 宿主（落盘）。 */
	private noteSession(sessionId: unknown, sink: AgentEventSink): void {
		if (typeof sessionId !== "string" || !sessionId || this.sessionId === sessionId) return;
		this.sessionId = sessionId;
		this.slot.sessionId = sessionId;
		sink.onSessionStarted?.(sessionId);
	}

	/** Optional cleanup hook invoked after each `sendPrompt` run settles. */
	protected async afterRunCleanup(): Promise<void> {}

	/**
	 * Inject a follow-up into the turn that is currently running through the ACP
	 * steering extension. The request answers as soon as the agent accepts the
	 * content; its output streams through the same `session/update` channel as the
	 * original prompt. `promptRequired` (the turn already settled) and transport
	 * failures return `idle` so the caller can fall back to a normal prompt.
	 */
	override get steerPreempts(): boolean {
		// `_session/steering` 接收内容即中止当前生成周期（扩展契约如此），与具体适配器无关。
		return true;
	}

	override async steer(prompt: string, attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		const run = this.active;
		if (!run || !run.slot.sessionId) return "idle";
		// 广告缺席也算没有通道：只有适配器明说 `supported` 才发这次 RPC，
		// 免得每个 ACP 引擎的第一次「插队」都白等一次 -32601。
		if (this.steeringState !== "supported") {
			if (this.steeringState === "unknown") this.steeringState = "unsupported";
			return "unsupported";
		}
		let content: AcpContentBlock[];
		try {
			content = buildAcpPromptContent(prompt, attachments, {
				hasExistingSession: true,
				systemPromptAppendix: this.systemPromptAppendix,
				driverLabel: this.name,
			});
		} catch {
			// e.g. an image format this engine cannot take: let the normal prompt path
			// surface its own error instead of losing the message here.
			return "idle";
		}
		try {
			const result = await run.slot.connection!.request<{ outcome?: string }>(
				ACP_STEER_METHOD,
				{
					sessionId: run.slot.sessionId,
					prompt: content,
					_meta: { steering: { idleBehavior: "promptRequired" } },
				},
				30_000,
			);
			return result?.outcome === "injected" ? "injected" : "idle";
		} catch (error) {
			if (error instanceof AcpRpcError && error.code === -32601) {
				// Method not found: this adapter predates the steering extension. 单向：不再尝试。
				this.steeringState = "unsupported";
				return "unsupported";
			}
			return "idle";
		}
	}

	/**
	 * Read the steering advertisement from the ACP `initialize` response.
	 *
	 * 广告缺省时保持 `unknown`（= 没有通道）：适配器自己才是权威，驱动不替它猜。
	 */
	private noteSteeringSupport(initResult: AcpInitializeResult): void {
		// 单向：`unsupported` 不会再被任何后来的广告翻回 `supported`。
		if (this.steeringState === "unsupported") return;
		this.steeringState = initResult._meta?.steering?.supported === true ? "supported" : "unsupported";
	}

	/**
	 * 能力位的唯一推导：**适配器广告为真才有**。
	 *
	 * 子类不再需要声明 `supportsSteering` —— 那会让「静态猜一次 + 运行期再校正」变成两个真相，
	 * 而广告本来就在第一轮之前就拿到了。
	 */
	override getEngineCapabilities(): AgentEngineCapabilities {
		const base = super.getEngineCapabilities();
		return this.steeringState === "supported" ? { ...base, steer: true } : { ...base, steer: false };
	}

	/**
	 * 启动窗口里的停止/销毁：本代不起了，并且**必须给一个终态**。
	 *
	 * 还没登记 run 就被停掉时这一代不会产生任何事件；只等收场回调的调用方（如 SCM 提交信息推断
	 * 里那个 `completed`）拿不到终态，就会一直等一个永远不会来的 `onTurnComplete`。
	 * 主对话路径的 sink 此时已被 `guardSink` 的 isCurrent 丢掉，所以报一次 `onError` 对界面无副作用。
	 *
	 * 消费掉 `abortRequested`（它只属于它被设置时的那一代），`disposed` 是终态、不需清。
	 */
	private stoppedBeforeStart(sink: AgentEventSink): boolean {
		if (!this.abortRequested && !this.disposed) return false;
		this.abortRequested = false;
		try {
			sink.onError(new Error(`${this.name} stopped before the turn started`));
		} catch {
			// 调用方的回调抛错不能反过来影响驱动的收场。
		}
		return true;
	}

	/**
	 * 起进程之前先占住这一代连接；抢不到就说明别的入口（历史重放 / 上一轮收场）正在用这条槽。
	 *
	 * 为什么不是"起完再 `beginOpen()`"：`resolveLaunchAsync` 里可能是最长 180s 的 `npm i -g`，
	 * 窗口内对端把槽拿走之后 `beginOpen` 会抛错，而那时子进程已经起了、没有任何人收它。
	 */
	private claimGeneration(origin: AcpSessionOrigin): boolean {
		try {
			this.slot.beginOpen(origin);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * `session/update` 的**唯一**路由：实时回合与历史重放共用这一份实现。
	 *
	 * 从前它有第二份（`replaySession` 里各写一遍），于是每加一种帧都要改两处，而且已经分叉：
	 * 压缩生命周期、`usage_update`、计划板只在实时路径存在。差别只由 `AcpUpdateRouting` 表达。
	 */
	private routeSessionUpdate(params: Record<string, any>, routing: AcpUpdateRouting): void {
		const update = params.update ?? {};
		const kind = update.sessionUpdate;
		const rootSessionId = routing.rootSessionId();
		const outerSessionId = typeof params.sessionId === "string" && params.sessionId ? params.sessionId : rootSessionId;
		const replaying = routing.replaying();
		const sink = routing.sink;

		if (kind === "subagent_update") {
			this.handleSubagentAnnouncement(update, outerSessionId, replaying, routing);
			return;
		}

		// Traffic of a native child session goes to that child's transcript. The RFD forbids
		// guessing a parent, so an unannounced child is dropped.
		if (outerSessionId !== rootSessionId) {
			const childSink = this.slot.subagentSinks.get(outerSessionId);
			if (!childSink) return;
			if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
				childSink.onTextDelta(update.content.text);
			} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
				childSink.onThinkingDelta(update.content.text);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				routing.tools.handle(outerSessionId, kind, update, childSink, false);
			} else if (kind === "session_message") {
				childSink.onMessage?.(subagentMessageFromUpdate(update, replaying));
			}
			return;
		}

		const handlePlanSessionUpdate = (updateKind: unknown, payload: Record<string, any>): boolean => {
			if (updateKind === "plan" && Array.isArray(payload.entries)) {
				sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(payload.entries).steps);
				return true;
			}
			if (updateKind === "plan_update" && payload.plan && typeof payload.plan === "object") {
				const plan = payload.plan as Record<string, unknown>;
				const planId = typeof plan.planId === "string" ? plan.planId : "";
				// Subagent TodoWrite checklists carry `plan:<parentToolUseId>`; keep them off the root board.
				if (planId.startsWith("plan:")) return true;
				if (plan.type === "items" && Array.isArray(plan.entries)) {
					sink.onPlanUpdate?.(normalizeSolPlanToPlanSteps(plan.entries).steps);
				} else if (plan.type === "markdown" && typeof plan.content === "string") {
					const trimmed = plan.content.trim();
					if (trimmed) {
						const extracted = extractPlanStepsFromMarkdown(trimmed);
						if (extracted.length > 0) sink.onPlanUpdate?.(extracted);
						sink.onPlanMarkdownUpdate?.(trimmed);
					} else {
						sink.onPlanMarkdownUpdate?.(null);
					}
				}
				return true;
			}
			if (updateKind === "plan_removed") {
				const planId = typeof payload.planId === "string" ? payload.planId : "";
				if (planId.startsWith("plan:")) return true;
				if (planId === "plan-mode") {
					sink.onPlanMarkdownUpdate?.(null);
				} else if (planId === "plan") {
					sink.onPlanUpdate?.([]);
				} else {
					sink.onPlanUpdate?.([]);
					sink.onPlanMarkdownUpdate?.(null);
				}
				return true;
			}
			return false;
		};

		if (replaying) {
			// 根转录已经在宿主自己的消息存储里，重放只还原「引擎侧事实」：命令表与计划板。
			// 压缩卡同理（随 keel 的存储落盘），重放再插一次就是重复。
			if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.updateNativeSlashCommands(update.availableCommands);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				// 根历史整段丢弃，但计划板仍要读这些帧里的工具名。
				const id = String(update.toolCallId ?? "");
				if (id) routing.tools.observeName(outerSessionId, id, update);
			} else if ((kind === "plan_update" || kind === "plan_removed") && handlePlanSessionUpdate(kind, update)) {
				// Replay plan_update/plan_removed on session/load while ignoring legacy `plan` replays.
			} else if (kind === "session_message") {
				// 重放出来的根会话消息宿主会丢掉（`replaying: true`），走同一条通道即可。
				sink.onSubagentMessage?.(subagentMessageFromUpdate(update, true));
			} else if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
				// 已在宿主存储里。
			} else {
				this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
			}
			return;
		}

		if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
			// 本 run 还没发过 `session/prompt`：这段文本只能是引擎自己的启动信息（`pi-acp` 会把
			// `pi vX / ## Context / ## Skills` 横幅当 agent_message_chunk 发出来，那是给 Zed 的欢迎语）。
			// 它不是回答，不落进 transcript —— 否则它会粘在第一条回复前面。
			if (!routing.promptIssued()) {
				this.onPreludeText(update.content.text);
				return;
			}
			sink.onTextDelta(update.content.text);
		} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
			if (!routing.promptIssued()) {
				this.onPreludeText(update.content.text);
				return;
			}
			sink.onThinkingDelta(update.content.text);
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			routing.tools.handle(outerSessionId, kind, update, sink, true);
		} else if (kind === "usage_update") {
			// ACP `UsageUpdate` = { used, size, cost? }：size 是模型的上下文窗口，
			// used 是当前占用。窗口给底栏的分母，占用给分子（两者都只有引擎知道）。
			if (
				this.contextWindowTrusted &&
				typeof update.size === "number" &&
				Number.isFinite(update.size) &&
				update.size > 0
			) {
				routing.usage.contextWindow = update.size;
			}
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
				routing.usage.contextUsed = update.used;
			}
			if (update.cost && typeof update.cost === "object") routing.usage.cost = update.cost as typeof routing.usage.cost;
			// 回合进行中就推一次：`session/prompt` 要等到回合结束才返回，
			// 手动 `/compact` 之后的回落值不能拖到那时才上屏（issue #1082）。
			if (routing.usage.contextUsed !== undefined) {
				sink.onUsageUpdate?.(
					routing.usage.contextWindow !== undefined
						? { contextTokens: routing.usage.contextUsed, contextWindow: routing.usage.contextWindow }
						: { contextTokens: routing.usage.contextUsed },
				);
			}
		} else if (kind === "compaction_update") {
			// ACP 的压缩生命周期（`session.compaction` 协商后才发）。宿主用它与
			// `compaction_summary_chunk` 画横幅/落摘要卡；未知 kind 仍走 onCustomUpdate。
			const compactionId = typeof update.compactionId === "string" ? update.compactionId : "";
			if (compactionId) {
				const summary = acpCompactionSummaryText(update.summary);
				const error = typeof update.error === "string" && update.error.trim() ? update.error.trim() : "";
				sink.onCompactionUpdate?.({
					compactionId,
					status: typeof update.status === "string" ? update.status : "in_progress",
					...(summary ? { summary } : {}),
					...(error ? { error } : {}),
				});
			}
		} else if (kind === "compaction_summary_chunk") {
			const compactionId = typeof update.compactionId === "string" ? update.compactionId : "";
			const text = acpCompactionSummaryText([update.content]);
			if (compactionId && text) sink.onCompactionSummaryChunk?.({ compactionId, text });
		} else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
			this.updateNativeSlashCommands(update.availableCommands);
		} else if (handlePlanSessionUpdate(kind, update)) {
			// handled above
		} else if (kind === "session_message") {
			sink.onSubagentMessage?.(subagentMessageFromUpdate(update, false));
		} else {
			this.onCustomUpdate(update, { sessionId: outerSessionId, replaying, sink });
		}
	}

	/**
	 * ACP `subagent_update`: the first one announces a child session on `parentSessionId`;
	 * later ones patch its labels/state. The host returns the sink that owns that child's
	 * transcript; nested announcements recurse through the child sink.
	 */
	private handleSubagentAnnouncement(
		update: Record<string, any>,
		parentSessionId: string,
		replaying: boolean,
		routing: AcpUpdateRouting,
	): void {
		const childSessionId = typeof update.sessionId === "string" ? update.sessionId : "";
		if (!childSessionId) return;
		const slot = this.slot;
		const merged = mergeSubagentInfo(slot.subagentInfo.get(childSessionId), update, parentSessionId, replaying);
		slot.subagentInfo.set(childSessionId, merged);
		if (merged.capabilities?.cancel) slot.subagentCancel.add(childSessionId);
		else slot.subagentCancel.delete(childSessionId);
		let childSink = slot.subagentSinks.get(childSessionId);
		if (!childSink) {
			const parentSink =
				parentSessionId === routing.rootSessionId() ? routing.sink : slot.subagentSinks.get(parentSessionId);
			childSink = parentSink?.onSubagentSpawned?.(merged);
			if (!childSink) return;
			slot.subagentSinks.set(childSessionId, childSink);
		}
		childSink.onState(merged);
	}

	/**
	 * 一轮的收场：取消/出错就退一代，干净收场就留着（空闲超时再关）。
	 *
	 * 这里**只**管连接与这一代的生命周期；每轮自己的清理（`afterRunCleanup`）归 `closeGeneration`，
	 * 因为 codex 的 model-rewrite 代理是**一代一个**，不能在回合之间关掉。
	 */
	private stopRun(run: ActiveAcpRun): Promise<void> {
		if (run.stopped) return run.stopped;
		run.stopped = (async () => {
			const connection = run.slot.connection;
			if (run.cancelled && connection) {
				for (const entry of run.pendingApprovals.values()) entry.resolve("cancel");
				run.pendingApprovals.clear();
				await connection.settleRequests();
				if (run.slot.sessionId) await connection.cancel(run.slot.sessionId, this.cancelMode);
			}
			if (run.cancelled || run.failed) await this.closeGeneration(run.cancelled ? "abort" : "turn-end");
			else if (!this.active) this.armIdleRelease();
			// 宿主的 `onTurnComplete` 可能已经开了下一轮：只有它没接上时才需要等自己收场。
			await run.done;
		})();
		return run.stopped;
	}

	/** 关闭这一代：连接 + 这一代自己的清理。唯一出口（abort / 出错收场 / 空闲 / dispose）。 */
	private async closeGeneration(reason: AcpSessionReleaseReason): Promise<void> {
		this.clearIdleRelease();
		this.generation = null;
		// 并发 release 只执行第一个回调，所以一代的清理不能塞进那个回调里；也用「欠一次」标记
		// 保证它不会因为两个入口（abort + run 收场）各关一次而被跑两遍。
		const owed = this.needsRunCleanup;
		this.needsRunCleanup = false;
		try {
			await this.slot.release(reason, async () => {
				await this.slot.connection?.stop();
			});
		} finally {
			if (owed) await this.afterRunCleanup().catch(() => undefined);
		}
	}

	/**
	 * 换掉这一代：复用的连接在空闲期死掉时用新进程顶替，然后把握手与协商重新走一遍。
	 *
	 * 只在「这一轮还没产出任何东西」时被调用（见 prompt 循环里的 retryable），所以不需要
	 * 回滚任何已上屏的内容；子行也由 `openGeneration` 的 reset + load 重放按老规矩重建。
	 */
	private async replaceGeneration(
		handlers: {
			onNotification: (update: { method: string; params: any }) => void;
			onRequest: (request: AcpServerRequest) => Promise<unknown>;
		},
		setReplaying: (value: boolean) => void,
		sink: AgentEventSink,
	): Promise<AcpConnection> {
		await this.closeGeneration("superseded");
		const cwd = this.cwd;
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (!this.claimGeneration("fresh")) throw new Error(`${this.name} is already running`);
		let spawned: ReturnType<typeof spawnChildPiped>;
		try {
			spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
		} catch (error) {
			await this.slot.release("superseded", async () => {});
			throw error;
		}
		this.needsRunCleanup = true;
		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			handlers.onNotification,
			handlers.onRequest,
		);
		this.slot.attachConnection(connection);
		await this.openGeneration(connection, sink, setReplaying);
		const generation = this.generation;
		if (generation) {
			await this.configureSession(connection, this.slot.sessionId, generation.initResult, generation.sessionResult);
		}
		return connection;
	}

	/**
	 * 能复用就复用：连接活着、槽空闲、且吐的就是当前对话的会话。
	 *
	 * 三个条件缺一不可：`sessionId` 不同说明宿主换了对话，`isClosed` 说明进程在空闲期死了——
	 * 后一种不能当“这一轮失败”，要重新开一代。
	 */
	private reusableConnection(): AcpConnection | null {
		const connection = this.slot.connection;
		if (!connection || this.slot.state !== "idle" || connection.isClosed) return null;
		if (!this.slot.sessionId || this.slot.sessionId !== this.sessionId) return null;
		return connection;
	}

	/** 干净收场后 arm：空闲到点就关，别让刚聊过的对话一直占着引擎进程。 */
	private armIdleRelease(): void {
		this.clearIdleRelease();
		if (this.disposed || this.slot.state !== "idle") return;
		const timer = setTimeout(() => {
			this.idleTimer = null;
			if (this.disposed || this.active || this.slot.state !== "idle") return;
			void this.closeGeneration("idle");
		}, GENERATION_IDLE_MS);
		timer.unref?.();
		this.idleTimer = timer;
	}

	private clearIdleRelease(): void {
		if (!this.idleTimer) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}

	/**
	 * Cancel one native child session on the active run's connection (ACP `session/cancel`
	 * with the child's `sessionId`). The protocol only permits this while the child
	 * advertised `capabilities.cancel`; the parent turn and siblings keep running.
	 */
	override async cancelSubagent(sessionId: string): Promise<boolean> {
		const run = this.active;
		if (!run || run.cancelled || !sessionId) return false;
		if (!run.slot.subagentCancel.has(sessionId)) return false;
		// The protocol requires pending permission requests of the cancelled session to be
		// answered with the `cancelled` outcome; resolve them before the engine drops them.
		for (const [requestId, entry] of run.pendingApprovals) {
			if (entry.params.sessionId === sessionId) {
				run.pendingApprovals.delete(requestId);
				entry.resolve("cancel");
			}
		}
		await run.slot.connection!.cancel(sessionId, this.cancelMode);
		return true;
	}

	/**
	 * Replay a persisted session with `session/load`, rebuilding only the native child
	 * conversations. The host already owns the root transcript, so root text/tool updates
	 * are ignored; the load replays children parent-first and the sinks are exactly the
	 * ones a live turn uses. The connection is closed as soon as the replay finishes.
	 */
	override async replaySession(sessionId: string, sink: AgentEventSink): Promise<boolean> {
		if (this.disposed || this.active || !sessionId) return false;
		const closeBarrier = this.slot.closeBarrier();
		if (closeBarrier) await closeBarrier;
		if (this.disposed) return false;
		// 这一代已经是这个会话且活着：子行本来就在内存里，不需要为“重建”再起一个进程。
		if (this.slot.state === "idle" && this.slot.connection && !this.slot.connection.isClosed) {
			return this.slot.sessionId === sessionId;
		}
		// The advertisement is a property of the agent binary: once it says "no load", stop paying
		// for a process spawn on every conversation switch.
		if (this.loadSupported === false) return false;
		const cwd = this.cwd;
		const launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		if (this.disposed) return false;
		// 同 `sendPrompt`：先占住这一代再起进程，抢不到就不起（别让子进程没人收）。
		if (!this.claimGeneration("replayed")) return false;
		let spawned: ReturnType<typeof spawnChildPiped>;
		try {
			spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
		} catch {
			await this.slot.release("superseded", async () => {});
			return false;
		}
		this.needsRunCleanup = true;

		let finish!: () => void;
		this.slot.sessionId = sessionId;
		const run: ActiveAcpRun = {
			slot: this.slot,
			cancelled: false,
			pendingApprovals: new Map(),
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		// 与真回合同一个工具卡生命周期：重放出来的子会话转录必须和活着时一模一样，流式输出也算。
		const tools = new AcpToolCallRouter(this.name);

		const connection = new AcpConnection(
			spawned.child,
			spawned,
			this.acpLabel,
			({ method, params }) => {
				if (settled || method !== "session/update") return;
				this.routeSessionUpdate(params, {
					sink,
					rootSessionId: () => sessionId,
					replaying: () => true,
					promptIssued: () => false,
					tools,
					usage: {},
				});
			},
			async (request) => {
				// History replay must not prompt the user; permissions belong to a live turn.
				if (request.method === "session/request_permission") {
					return formatAcpPermissionResponse(request.params as AcpPermissionRequestParams, "cancel");
				}
				throw new AcpRpcError(`Unsupported ${this.acpLabel} request during replay: ${request.method}`, -32601);
			},
		);
		run.slot.attachConnection(connection);
		run.slot.opened(sessionId);

		try {
			const initResult = await connection.initialize(this.getInitializeOptions());
			// 广告也是重放入口的事实：不记的话，一次历史恢复之后 steering 又变回"未知"，
			// 同一份广告两个入口只写了一个（loadSupported 记了，steering 没记）。
			this.noteSteeringSupport(initResult);
			await this.beforeSessionOpen(connection, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			// 这份记忆是单向的，且由上面那次早退兑现：运行期证明过「不支持」之后，广告再好也不再见一次
			// （与 steering 同一口径）。
			const canLoadSession = caps?.loadSession === true || (caps?.loadSession !== false && !sessionCaps?.resume);
			this.loadSupported = canLoadSession;
			if (!canLoadSession) return false;
			sink.onSubagentReset?.();
			await connection.request(
				"session/load",
				{
					...this.getSessionParams(cwd, this.mcpServersForAgent(this.getMcpServers(cwd), initResult)),
					sessionId,
				},
				SESSION_LOAD_TIMEOUT_MS,
			);
			return true;
		} catch {
			// A load that failed midway may have announced a subset of the children; the host
			// clears them when this returns false (UniversalSession drops the partial rows).
			return false;
		} finally {
			settled = true;
			if (this.active === run) this.active = undefined;
			// 先 resolve `run.done` 再收代：abort()/dispose() 可能已经开了同一次 release，
			// 而那边的关闭回调在 `await run.done`。把它放到 release 之后，两边就互相等死了。
			finish();
			// 重放用它自己的连接（不复用、不保活）：它只为「历史子行缺失」服务，用户不一定接着说话，
			// 没必要为此常驻一个引擎进程。
			await this.closeGeneration("replay-end");
		}
	}

	async abort(): Promise<void> {
		const run = this.active;
		if (!run) {
			// 生成还没登记（等 closeBarrier / 解析或自动安装适配器）：记下来，让这次呈报在下一个
			// await 之后自行收场，而不是等它起了进程、把工具跑完才发现没人要它。
			this.abortRequested = true;
			return;
		}
		run.cancelled = true;
		await this.stopRun(run);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.abort();
		// 空闲保活的一代也要收：`abort()` 没活可停时不会动它。
		await this.closeGeneration("dispose");
	}
}
