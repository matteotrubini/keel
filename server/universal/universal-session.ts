import { startTurnTiming, finishTurnTiming } from "../turn-timing.js";
import { normalizeQuickAskSettings } from "../quick-ask-settings.js";
import { normalizeComposerCompleteSettings } from "../composer-complete-settings.js";
import { normalizeBotDraftSettings } from "../bot-draft-settings.js";
import { captureQuickAskConversation } from "../quick-ask-context.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDefaultDataDir } from "../../shared/data-dir.js";
import { isDefaultConversationTitle } from "../core/runtime/conversation-rows.js";
import { applySubagentModelPolicy } from "../core/runtime/subagent-model-policy.js";
import type { DispatchSession, TerminalManagerLike } from "../engine-service.js";
import { buildSnapshotProduct, SnapshotSinkSet } from "../snapshot-sinks.js";
import type { SnapshotProduct } from "../snapshot-channel.js";
import type {
	ClientMessage,
	CommandDef,
	ConversationSummary,
	ElsewhereRunning,
	ModelInfo,
	PromptAttachment,
	ServerMessage,
	SessionSearchResult,
	UiMessage,
	UiState,
	UiSettingsState,
	UiVisionBridgeModel,
	UiContentBlock,
	UiTextBlock,
	UiModelConfigEntry,
	WorktreeInfo,
	SlashCommandInfo,
	ToolBridgeEngineId,
	ToolBridgeTransport,
	UiQueuedQuestion,
	UiToolApproval,
	QuestionAnswer,
	PlanState,
	PlanStep,
	AgentEngineCapabilities,
	QueuedPromptAttachment,
} from "../protocol.js";
import type { ComposerDraftValue } from "../core/runtime/composer-drafts.js";
import { normalizeDraftAttachments } from "../core/runtime/composer-drafts.js";
import { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import { FilesService } from "../files-service.js";
import { uploadLimitBytes } from "../payload-limits.js";
import { TerminalManager, makePersistentTerminalTools } from "../terminals.js";
import { backgroundToolFace } from "../bg-tasks/index.js";
import { TERMINAL_TOOL_NAMES } from "../tool-manager.js";
import { unattendedApprovalTimeoutMs } from "../tool-approval.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBackgroundPanel, type BackgroundPanel } from "../background-panel.js";
import { EMPTY_PANEL_TASKS } from "../background-task-service.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { ModelAdminService } from "../model-admin.js";
import { WebUIContext } from "../webui-context.js";
import { createUniversalUiBridge, type UniversalUiBridge } from "./session-ui-bridge.js";
import type {
	AgentCompactionSummaryChunk,
	AgentCompactionUpdate,
	AgentEventSink,
	AgentSubagentMessage,
	AgentTurnMeta,
	BaseAgentDriver,
	SteerOutcome,
} from "./driver-base.js";
import { turnCostOf } from "./turn-cost.js";
import { planLiveDelivery, type LiveDeliveryPlan } from "./live-delivery.js";
import {
	planSubagentSpawn,
	resolveSubagentThinking,
	subagentSpawnSpecOf,
	type UniversalSubagentSpawnSpec,
} from "./subagent-spawn-plan.js";
import { probeClaudeCode } from "./drivers/claude-catalog.js";
import { hasClaudeAcpAdapter } from "./drivers/claude-acp-driver.js";
import { probeCodex } from "./drivers/codex-catalog.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import {
	applyToolCallArgs,
	buildRebuiltContext,
	canSteerTurn,
	closeOrphanToolCalls,
	makeToolCallBlock,
	makeTurnErrorMessage,
	type ActiveCompaction,
	type ActiveUniversalTurn,
} from "./turn-plan.js";
import { deleteUniversalMessage, rollbackUniversalSession, type TranscriptEditHost } from "./transcript-edits.js";
import {
	acpSubagentCardId,
	createAcpReplayState,
	createAcpSubagentSink,
	dropDeferredAcpSettles,
	ensureAcpSubagentConversation,
	getLiveSubagentsCount,
	makeAcpSubagentCard,
	markAcpSubagentDescendantsUnknown,
	noteAcpSubagentTurnEnd,
	removeAcpSubagentConversations,
	runDeferredAcpSettles,
	scheduleAcpReplay,
	settleAcpSubagentsAtTurnEnd,
	subagentContentText,
	type AcpSubagentCard,
	type AcpSubagentCardHost,
	type AcpSubagentRuntimeHost,
} from "./acp-subagent-runtime.js";
import {
	type ClientStateStore,
	normalizePathKey,
	normalizeUiLayout,
	type ClientSettings,
	settingsPresetToUi,
} from "../client-state.js";
import { messageTextWithQuotes } from "../text-quote.js";
import {
	readModelsJson,
	getModelThinkingLevelFromSettings,
	saveModelThinkingLevelToSettings,
} from "../model-resolver.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { DEFAULT_PROMPT_DISABLED, DEFAULT_PROMPT_TEMPLATE } from "../prompt-composer.js";
import { currentCorePluginsHandle } from "../core-plugins-handle.js";
import { unsupportedToolInfo } from "../tool-info.js";
import { conversationRowKind } from "../conversation-rows.js";
import { SandboxManager } from "../sandbox-service.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import { getWorktreeContext, removeWorktree } from "../worktree-service.js";
import { MarkerService } from "../marker-service.js";
import { stripMarkers } from "../markers/index.js";
import type { PageCallRequest, PageCallResult } from "../core/runtime/browser-page-tool.js";
import type { PhoneCallRequest, PhoneCallResult } from "../core/runtime/contracts/phone.js";
import { normalizePhoneBridgeTimeoutMs } from "../core/runtime/domains/ui-bridge/timeout.js";
import { bridgeToolContext, buildKeelHostTools } from "../tool-bridge-host.js";
import { getSharedMemoryService } from "../memory/index.js";
import type { AskUserPort } from "../core/runtime/adapters/tools/ask-question.js";
import {
	InteractionInbox,
	createAskUserWaiter,
	type AskUserWaiter,
} from "../core/runtime/domains/interactions/index.js";
import type { QuestionResult } from "../core/runtime/pending-question.js";
import {
	collectToolBridgeCandidates,
	selectToolBridgeCandidates,
	toolBridgeInventory,
} from "../tool-bridge-inventory.js";
import { isToolBridgeEngineId, resolveToolBridgeConfig } from "../tool-bridge-settings.js";
import {
	internalMcpRegistry,
	isInternalMcpToolEligible,
	unwrapInternalMcpToolName,
	type InternalMcpToolDef,
} from "./internal-mcp.js";
import { SlashCommandsService, parseSlash } from "../slash-commands.js";
import { parseSubagentSlash } from "./subagent-slash.js";
import { discoverDiskSkills, readSkillInstruction, type DiscoveredSkill } from "../skill-discovery.js";
import type { SkillCatalogEntry } from "../skill-tool.js";
import { historyRowsPage, SentHistoryRows, type HistoryRowSource, type HistoryRowsPage } from "./history-rows.js";
import { lastUserMessageAt } from "../core/runtime/domains/history/edited-at.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { ClaimStore } from "../claim-store.js";
import { claimBriefingText, refreshClaimsForTurn, type ParallelPeerView } from "../claim-files-tool.js";
import { turnContextNoteOf, type TurnContextNote } from "../core/runtime/contracts/turn-context.js";
import { extractTouches } from "../conversation-touches.js";
import {
	scanAtMentions,
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
} from "./universal-attachments.js";
import type {
	PluginCommandDef,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
} from "../plugins.js";
import { PluginTurnTimer } from "../core/runtime/plugin-run-timing.js";
import { generateScmCommitMessageWithInference } from "../scm-commitmsg.js";
import { toWireModel } from "../core/runtime/domains/models/catalog.js";
import { commitSettingsPatch, type SettingsCommitInput } from "../settings-commit.js";
import { getAppVersion } from "../pkg-info.js";
import { createUpdateChecker, type UpdateChecker } from "../update-service.js";
import { createQueuedEntry, removeQueuedEntry, toQueuedPromptItems } from "../queue-utils.js";
import {
	SubagentTemplatesStore,
	DEFAULT_TEMPLATES,
	type SubagentTemplate,
	pickTemplatePrompt,
} from "../subagent-templates.js";
import {
	type SubagentToolHost,
	type SubagentSnapshot,
	type SubagentState,
	subagentTitle,
	isSubagentTerminal,
	computeWaitCapMs,
	makeSubagentTools,
	CONVERSATION_TOOL_NAME,
} from "../subagents.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import { createSubagentNotices, shouldAutoNotify, type SubagentNotices } from "../subagent-notices.js";
import { contextUsagePercent, type ContextWindowSource } from "../core/runtime/context-usage-percent.js";
import { deriveSubagentActivity } from "../core/runtime/subagent-activity.js";
import { THINKING_LEVELS, clampThinkingLevelToSupported } from "../core/runtime/thinking-levels.js";
import { delegateNoticeText } from "../core/runtime/delegate-mode.js";
import { delegateCompletionNotice, dispatchToDelegate } from "./delegate-dispatch.js";
import { buildHandoffBrief, messageText, renderHandoffPrompt } from "./handoff.js";
import { planModeNoticeText } from "../core/runtime/plan-mode.js";
import {
	recordSubagentHandoff,
	formatSubagentHandoffMessage,
	type SubagentHandoffRecord,
} from "../subagent-handoff.js";
import type { DriverFactory } from "./universal-service.js";
import { pick, type ServerLang } from "../i18n.js";
import { fetchRemoteSkillMarket, fetchRemoteSkillContent, fetchRemoteMcpMarket } from "../market-service.js";
import {
	exportPresetVia,
	importPresetVia,
	importPresetFromUrlVia,
	pushPresetCatalogVia,
	sharePresetVia,
	sanitizePresetSettings,
	type PresetSharePort,
} from "../preset-share.js";

const SNAPSHOT_INTERVAL_MS = 60;
/**
 * A browser refresh or a short network drop detaches the last sink for a moment. Pending
 * approvals/questions wait this long for a reattach instead of being denied/cancelled at
 * once. A session that never had a client (plugin:/scheduler: runs) still fails fast.
 */
const DETACHED_CLIENT_GRACE_MS = 30_000;

/** 把一份完整状态拆成「出帧闸要的输入」：light 参与内容键，messages 单独走（全量带上 / 增量切片）。 */
function snapshotProductOf(state: UiState): SnapshotProduct {
	const { messages, ...light } = state;
	return buildSnapshotProduct(light, messages);
}

export class UniversalSession implements DispatchSession {
	public cwd: string;
	private readonly clientId: string;
	private readonly sinks = new Set<(msg: ServerMessage) => void>();
	/**
	 * 出帧闸（每 sink 一份基线，判定全在 `snapshot-channel`）：本类只产 `SnapshotProduct`。
	 * 按实例持有而不是模块级——`send` 在引擎热切换时会被复用，基线跨引擎串用会错发增量。
	 */
	private readonly snapshots = new SnapshotSinkSet(() => this.sinks);
	/** 合帧窗口内有人要求整包（消息正文原地变了，增量装不下）时置位，出帧时清零。 */
	private pendingFullFrame = false;
	private readonly store: UniversalSessionStore;
	private readonly stateStore?: ClientStateStore;
	private driver: BaseAgentDriver;
	private readonly sandboxes: SandboxManager;
	private readonly markerSvc: MarkerService;
	private worktreeInfo: WorktreeInfo | null = null;
	private readonly dataDir: string;

	private readonly files: FilesService;
	private readonly terminals: TerminalManager;
	private readonly bg: BackgroundPanel;
	private readonly modelAdmin: ModelAdminService;
	private readonly agentDir: string;

	private readonly slash: SlashCommandsService;
	private readonly pluginToolsProvider?: (cwd?: string) => unknown[];
	private readonly pluginCommandsProvider?: () => PluginCommandDef[];
	private readonly schedulerStore?: () => SchedulerStore | undefined;
	private readonly claimStore?: () => ClaimStore | undefined;
	private readonly parallelPeersProvider?: () =>
		| ((
				cwd: string,
				excludeConvId?: string,
				excludeClientId?: string,
		  ) => Array<ParallelPeerView & { sameClient?: boolean }>)
		| undefined;
	private readonly onQuit?: () => boolean;
	private readonly subagentTemplates: SubagentTemplatesStore;
	private skillsCache: DiscoveredSkill[] = [];

	private disposed = false;
	// 构造时并不知道本引擎是不是客户端的活动引擎：MultiEngineBroker.ensureAttached 挂载完会立刻
	// setEngineActive(engine === activeEngine)。若默认 true，后台挂载的引擎会在归属确定前的 attach
	// 帧里把「服务启动目录的空白对话」当活动对话推进合并侧栏——用户看到一条 cwd=服务启动目录的
	// 幻影「新对话」。默认 false，等归属确定（setEngineActive）后再亮出活动空白对话。
	private engineActive = false;
	private rev = 1;
	private version = 1;
	// 只由 `activateConversation()` / 少数建新对话的路径写入（构造器里必然写一次，TS 看不到方法内的赋值）。
	private activeConvId = "";
	private conversations = new Map<string, UniversalConversation>();
	private readonly conversationDrivers = new Map<string, BaseAgentDriver>();
	private readonly activeTurns = new Map<string, ActiveUniversalTurn>();
	private readonly conversationAborts = new Map<string, Promise<void>>();
	/** `session/load` 重放运行态（在途 / 已试 / 待 wait 的 promise / 抖动定时器）单源在 `acp-subagent-runtime.ts`。 */
	private readonly acpReplay = createAcpReplayState();
	/** 上面那份端口的缓存：只在第一次用到时装配，之后复用。 */
	private acpHostCache: AcpSubagentRuntimeHost | null = null;

	public get isStreaming(): boolean {
		return this.activeTurns.has(this.activeConvId);
	}
	private projectGeneration = 0;
	private switchingProject = false;
	private markerOrigins = new Map<string, { conv: UniversalConversation; cwd: string }>();
	private readonly deltaSeqByConversation = new Map<string, number>();
	private snapshotTimer: NodeJS.Timeout | null = null;
	/**
	 * 每条对话上一次拼进正文的事实指纹（与内核 `TurnRunner.lastTurnContext` 同口径）：同一份事实
	 * 不重复拼。ACP 只有「正文」这一种物理落点，所以去重是省 token 与不让历史堆积过期简报的手段；
	 * 前缀缓存靠的仍是「落进转录」这个事实本身。
	 */
	private readonly turnContextKeys = new Map<string, string>();
	/** Engine permission requests awaiting a human answer: approval id -> request info. */
	private readonly pendingApprovals = new Map<
		string,
		{
			requestId: string;
			toolName: string;
			driver?: BaseAgentDriver;
			conversationId?: string;
			/** Re-sent to a sink that attaches after a refresh, so the dialog survives the gap. */
			frame: Extract<ServerMessage, { type: "tool_approval_pending" }>;
		}
	>();
	/** The last browser went away: hold approvals/questions briefly for a reconnect. */
	private detachGraceTimer: NodeJS.Timeout | null = null;
	private detachGraceExpired = false;
	/** Auto-deny timers for approvals nobody may answer (unattended runs). */
	private readonly approvalTimers = new Map<string, NodeJS.Timeout>();
	private readonly pendingPageCalls = new Map<
		string,
		{ resolve: (res: PageCallResult) => void; timer: NodeJS.Timeout }
	>();
	private readonly pendingPhoneCalls = new Map<
		string,
		{ resolve: (res: PhoneCallResult) => void; timer: NodeJS.Timeout }
	>();
	private pageCallSeq = 0;
	private phoneCallSeq = 0;
	private readonly askWaiter: AskUserWaiter;
	private readonly questionCreatedAt = new Map<string, number>();
	private readonly sessionDrafts = new Map<string, ComposerDraftValue>();

	private readonly engine: ToolBridgeEngineId;
	private readonly planStore: PlanStore;
	private readonly backgroundTasks?: BackgroundTaskService;
	private currentModel = "default";
	private thinkingLevel = "medium";
	private lang = "zh";
	private readonly modelsMap = new Map<
		string,
		{
			id: string;
			name: string;
			provider: string;
			vision: boolean;
			contextWindow?: number;
			contextWindowSource?: "discovered" | "override" | "unknown";
		}
	>();
	private modelsListed = false;
	private firstModelListId?: string;
	/**
	 * 引擎运行时自报的上下文窗口（ACP `usage_update.size`、codex `modelContextWindow`）。
	 * 出帧时窗口只有一个来源 `resolveCurrentModelContextMeta()`，记在这里它才读得到；
	 * 否则手里握着真窗口也会被覆盖成 0，底栏只能显示「用量 / 未知」。
	 */
	private readonly runtimeContextWindows = new Map<string, number>();
	/** 每对话的累计成本读数基线（累计口径的成本取差分用）。 */
	private readonly costBaselines = new Map<string, number>();

	private readonly driverFactory?: DriverFactory;
	private onRunEvent?: (event: PluginRunEvent) => void;
	private onConversationChanged?: () => void;
	/**
	 * 别处持有方投影（宿主注入）：本引擎里**别的席位**还开着的对话。
	 * 引擎自己那份 `conversations` 帧是逐席位的，没有这张表就永远看不到「同一引擎、另一个页面开着」的会话
	 * （跨引擎页由 broker 合并，引擎内部这一层得自己补）。
	 */
	private readonly elsewhereProvider?: () => ElsewhereRunning[];
	private readonly internalMcpUrl?: () => string | null;
	private lastPluginConversationId = "";
	private readonly subagentDrivers = new Map<string, BaseAgentDriver>();
	private subagentHandoffs: SubagentHandoffRecord[] = [];
	private readonly subagentWaitListeners = new Set<() => void>();
	/** 完成通知的合并/熔断/提交点与 pi 引擎同一份实现；本层只提供口（见 `noteConversation`）。 */
	private readonly subagentNotices: SubagentNotices;
	public readonly subagentHost: SubagentToolHost;
	private readonly uiBridge: UniversalUiBridge;
	/** 桌面部（statuses / widgets）：形状与寿命规则全在 `session-ui-bridge.ts`，这里只转发。 */
	public get webUi(): WebUIContext {
		return this.uiBridge.webUi;
	}
	private readonly updater: UpdateChecker;

	constructor(opts: {
		clientId: string;
		cwd: string;
		dataDir?: string;
		agentDir?: string;
		send: (msg: ServerMessage) => void;
		store: UniversalSessionStore;
		planStore?: PlanStore;
		stateStore?: ClientStateStore;
		driver: BaseAgentDriver;
		driverFactory?: DriverFactory;
		lang?: string;
		engine?: string;
		backgroundTasks?: BackgroundTaskService;
		pluginToolsProvider?: (cwd?: string) => unknown[];
		pluginCommandsProvider?: () => PluginCommandDef[];
		/** 定时任务调度存储（宿主注入：`UniversalAgentService.schedulerStore`）。 */
		schedulerStore?: () => SchedulerStore | undefined;
		/** 并行认领表（宿主注入：`UniversalAgentService.claimStore`）。 */
		claimStore?: () => ClaimStore | undefined;
		/** 跨引擎同项目并行对话查询（宿主注入）。 */
		parallelPeersProvider?: () =>
			| ((
					cwd: string,
					excludeConvId?: string,
					excludeClientId?: string,
			  ) => Array<ParallelPeerView & { sameClient?: boolean }>)
			| undefined;
		onQuit?: () => boolean;
		onRunEvent?: (event: PluginRunEvent) => void;
		onConversationChanged?: () => void;
		/** 别处持有方投影（宿主注入：本引擎里别的席位还开着的对话）。 */
		elsewhere?: () => ElsewhereRunning[];
		/** 这条对话是不是**别的席位**的当前对话（新席位开局不许默默落上去，否则两个页面同时写同一份）。 */
		isHeldElsewhere?: (convId: string) => boolean;
		internalMcpUrl?: () => string | null;
	}) {
		this.clientId = opts.clientId;
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir ?? (opts.stateStore as any)?.dataDir ?? "";
		this.agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? "";
		const engine = opts.engine ?? opts.driver.engineId ?? opts.driver.id;
		this.engine = isToolBridgeEngineId(engine) ? engine : "claude";
		this.backgroundTasks = opts.backgroundTasks;
		this.schedulerStore = opts.schedulerStore;
		this.claimStore = opts.claimStore;
		this.parallelPeersProvider = opts.parallelPeersProvider;
		this.sinks.add(opts.send);
		this.store = opts.store;
		this.planStore = opts.planStore ?? new PlanStore();
		this.stateStore = opts.stateStore;
		this.driver = opts.driver;
		// Restore the UI-selected permission mode (env stays the fallback when unset).
		try {
			const savedMode = this.stateStore?.getSettings(this.clientId)?.claudePermissionMode;
			if (savedMode) this.driver.setPermissionMode?.(savedMode);
		} catch {}
		this.driverFactory = opts.driverFactory;
		this.pluginToolsProvider = opts.pluginToolsProvider;
		this.pluginCommandsProvider = opts.pluginCommandsProvider;
		this.onQuit = opts.onQuit;
		this.onRunEvent = opts.onRunEvent;
		this.onConversationChanged = opts.onConversationChanged;
		this.elsewhereProvider = opts.elsewhere;
		this.internalMcpUrl = opts.internalMcpUrl;
		this.askWaiter = createAskUserWaiter({
			inbox: new InteractionInbox(() => {}),
			transport: { send: (msg) => this.send(msg), isClosed: () => this.disposed },
			nextId: () => `q-${this.clientId}-${randomUUID()}`,
			onChanged: () => {
				const pending = this.askWaiter.list();
				const ids = new Set(pending.map((item) => item.id));
				for (const item of pending) {
					if (!this.questionCreatedAt.has(item.id)) this.questionCreatedAt.set(item.id, Date.now());
				}
				for (const id of this.questionCreatedAt.keys()) {
					if (!ids.has(id)) this.questionCreatedAt.delete(id);
				}
				this.pushQuestionQueue();
				this.emitConversations();
				this.flushSnapshot();
			},
		});
		this.sandboxes = new SandboxManager(this.dataDir);
		assertEngineWorkspaceSupported(this.sandboxes, this.cwd, this.engine);
		void this.refreshWorktreeInfo();
		this.lang = opts.lang ?? "zh";
		this.subagentNotices = createSubagentNotices({
			now: () => Date.now(),
			deliver: (parentId, text) => this.noteConversation(parentId, text),
			markNotified: (runId) => this.markSubagentNotified(runId),
			markNotifyFailed: (runId, reason) => this.markSubagentNotifyFailed(runId, reason),
			// 会话字段就是本引擎的持久半边：已通知 / 已按终态失败留痕的 run 不再通告。
			isNoticeSettled: (runId) => {
				const conv = this.conversations.get(runId);
				return Boolean(conv?.subagentNotifyAt || conv?.subagentNotifyError);
			},
			warn: (text, textEn) => this.emitNotice("warning", text, textEn),
		});
		// 桌面部：活动对话 + 条目寿命都归写者（实现在 `session-ui-bridge.ts`，这里只装配）。
		this.uiBridge = createUniversalUiBridge({
			send: (msg) => this.send(msg),
			activeConversationId: () => this.activeConvId,
		});
		this.updater = createUpdateChecker({
			agentDir: this.agentDir,
			dataDir: this.dataDir,
			// 与 pi 引擎同口径：webui 行比 keel 自身版本（非 pi 引擎传 `includePiCore: false`）。
			getAppVersion: () => getAppVersion(),
			getCwd: () => this.cwd,
			getLang: () => this.lang,
			emit: (msg) => {
				if (!this.disposed) this.send(msg);
			},
			includePiCore: false,
		});

		const templatesPath = join(resolveDefaultDataDir({ explicit: this.dataDir }), "subagent-templates.json");
		this.subagentTemplates = new SubagentTemplatesStore(templatesPath);

		this.subagentHost = {
			// 位置参数在这里一次落成具名规格（`subagentSpawnSpecOf` 是唯一解包点），判定与副作用全在 `spawnHostSubagent`。
			spawnSubagent: async (...args) => (await this.spawnHostSubagent(subagentSpawnSpecOf(...args))).convId,
			getSubagent: (convId: string) => {
				const conv = this.conversations.get(convId);
				if (!conv || !conv.isSubagent) return undefined;
				return this.subagentToSnapshot(conv);
			},
			listSubagents: (scope?: "all" | "subagent" | "persistent") => this.listSubagents(scope),
			steerSubagent: async (convId: string, message: string) => {
				await this.steerSubagent(convId, message);
				return { state: "queued" as const };
			},
			waitForSubagentSettle: (ids, opts) => this.waitForSubagentChange(ids, opts),
			stopSubagent: (convId: string) => this.stopSubagent(convId),
			listTemplates: () =>
				this.subagentTemplates
					.list()
					.filter((t) => t.enabled !== false)
					.map((t) => ({
						name: t.name,
						description: t.description,
						descriptionEn: t.descriptionEn,
						model: t.model,
						thinkingLevel: t.thinkingLevel,
					})),
			isTemplateUsable: (name: string) => {
				const t = this.subagentTemplates.get(name);
				return !!t && t.enabled !== false;
			},
			getActiveConversationId: () => this.activeConvId,
			dismissSubagent: async (convId: string, opts?: { force?: boolean }) => {
				const conv = this.conversations.get(convId);
				if (!conv) return { ok: false, reason: "not_found" };
				if (convId === this.activeConvId) return { ok: false, reason: "active" };
				if (!conv.isSubagent && !conv.subagentParentId) return { ok: false, reason: "not_subagent" };
				await this.dismissConversation(convId, true, opts?.force);
				const stillThere = this.conversations.has(convId);
				return stillThere ? { ok: false, reason: "retained" } : { ok: true };
			},
			getWatchdogTimeoutMs: () => 20 * 60_000,
			handoffSubagent: (fromRunId: string, toRunId: string, payload: string) =>
				this.handoffSubagent(fromRunId, toRunId, payload),
			lang: () => this.lang as ServerLang,
		};

		this.slash = new SlashCommandsService({
			emit: (msg) => this.send(msg),
			cwd: () => this.cwd,
			newChat: () => this.newChat(),
			prompt: (text) => this.prompt(text),
			setModel: (id) => this.setModel(id),
			setCwd: (path) => this.setCwd(path),
			setThinking: (level) => this.setThinking(level),
			renameSession: async (name) => {
				await this.renameConversation(this.activeConvId, name);
				this.emitNotice("info", `已重命名当前会话为「${name}」`, `Renamed current session to "${name}"`);
			},
			getSessionName: () => this.activeConv.title,
			refreshSessions: () => this.refreshSessions(),
			onQuit: () => this.onQuit?.() ?? false,
			getModel: () => this.resolveCurrentModelInfo(),
			getAvailableModels: async () => this.listAvailableModelsForSlash(),
			getSkills: async () => this.collectUniversalSkills(),
			getExtraCommands: async () => {
				const driverCmds = this.driver.getSlashCommands ? await this.driver.getSlashCommands() : [];
				const subagentCmd: SlashCommandInfo = {
					name: "subagent",
					description:
						this.lang === "zh"
							? "派发后台子代理（同引擎；可 --model 指定本引擎目录里的模型，--template 用子代理模板）"
							: "Spawn a background subagent (same engine; --model picks a model from this engine, --template uses a subagent template)",
					argumentHint: "[--model <provider/id>] [--template <名称>] <提示词>",
					argumentHintEn: "[--model <provider/id>] [--template <name>] <prompt>",
					source: "builtin",
				};
				return [subagentCmd, ...driverCmds];
			},
			execExtraCommand: async (name, args) =>
				this.driver.execSlashCommand
					? await this.driver.execSlashCommand(name, args, {
							emitNotice: (lvl, txt, txtEn) => this.emitNotice(lvl, txt, txtEn),
						})
					: false,
			compact: async (args) => {
				await this.compactActiveConversation(args);
			},
			supportsCompact: () => Boolean(this.driver.handlesNativeSlashCommand?.("compact")),
			getSupportedThinkingLevels: () =>
				typeof this.driver.getSupportedThinkingLevels === "function"
					? this.driver.getSupportedThinkingLevels(this.currentModel)
					: [...THINKING_LEVELS],
			reload: async () => {
				await this.reloadSessionResources();
			},
			pluginCommands: () => this.pluginCommandsProvider?.() ?? [],
			execPluginCommand: async (name, args) => {
				const def = this.pluginCommandsProvider?.().find((c) => c.name === name);
				if (!def) return false;
				try {
					// 命令跑在**当前这条对话**上（切会话不串台、寿命跟这条对话走）。
					const uiContext = this.uiBridge.uiContextOf(this.activeConversationId());
					const result = await def.run(args, {
						clientId: this.clientId,
						uiContext,
						webUi: uiContext,
					} as any);
					if (typeof result === "string" && result.trim()) {
						this.emitNotice("info", result, result);
					}
				} catch (err) {
					const msg = (err as Error).message;
					this.emitNotice("error", `插件命令 /${name} 执行失败：${msg}`, `Plugin command /${name} failed: ${msg}`);
				}
				return true;
			},
		});

		const markerStateStore =
			this.stateStore ??
			({
				getMarkerSettings: () => ({ disabledMarkers: [] }),
				saveMarkerSettings: () => {},
			} as unknown as ClientStateStore);

		this.markerSvc = new MarkerService({
			clientId: this.clientId,
			stateStore: markerStateStore,
			emit: (msg) => this.send(msg),
			isDisposed: () => this.disposed,
			getActiveConversationId: () => this.activeConvId,
			getSessionManager: () => undefined,
			renameConversation: (convId, title) => {
				const origin = this.markerOrigins.get(convId);
				if (!origin || this.disposed) return;
				origin.conv.title = title;
				origin.conv.updatedAt = Date.now();
				if (!origin.conv.isEphemeral) this.store.queueWrite(origin.cwd, origin.conv);
				this.stateStore?.saveSessionTitle(origin.cwd, convId, title);
				if (normalizePathKey(this.cwd) === normalizePathKey(origin.cwd)) {
					this.emitConversations();
					this.flushSnapshot();
					void this.refreshSessions();
				} else {
					void this.pushSessionsForCwd(origin.cwd);
				}
			},
			refreshMarkers: () => this.flushSnapshot(),
			onActionsChange: (convId) => {
				if (convId === this.activeConvId) this.flushSnapshot();
			},
			lang: () => this.getLang() as any,
			// 这条路径有 actionSuggestions overlay（`getActionSuggestions`），action/suggest 可以执行。
			capabilities: () => ({ actions: true }),
		});
		if (this.engine === "claude") {
			this.currentModel = "default";
			// 模型表的预填是驱动声明的事实；不声明（测试替身 / 别的引擎）就只复位到默认。
			if (opts.driver.builtinModels?.length) this.seedBuiltinModels(opts.driver.builtinModels);
		} else if (opts.driver.id === "codex") {
			this.currentModel = "default";
			this.thinkingLevel = "medium";
		} else {
			this.currentModel = (opts.driver as any).currentModel ?? "default";
		}
		const savedModel =
			opts.stateStore?.getProjectModel(opts.clientId, opts.cwd, this.engine) ??
			opts.stateStore?.getDefaultModel(this.engine);
		if (savedModel) {
			// Retired Claude 3.x ids saved by older builds make every turn fail; fall back to the CLI default.
			this.currentModel = opts.driver.normalizeModelId?.(savedModel) ?? savedModel;
		}
		// The driver must run the model the UI shows, not its own construction-time default.
		void Promise.resolve(this.driver.setModel?.(this.currentModel)).catch(() => {});

		const rememberedThinking = getModelThinkingLevelFromSettings(this.currentModel, this.agentDir);
		if (rememberedThinking) {
			this.thinkingLevel = rememberedThinking;
		}

		if (typeof this.driver.getSupportedThinkingLevels === "function") {
			const supported = this.driver.getSupportedThinkingLevels(this.currentModel);
			if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
				this.thinkingLevel = clampThinkingLevelToSupported(supported, this.thinkingLevel);
			}
		}

		if (typeof this.driver.setThinkingLevel === "function") {
			this.driver.setThinkingLevel(this.thinkingLevel);
		}

		this.modelAdmin = new ModelAdminService({
			agentDir: this.agentDir,
			emit: (msg) => this.send(msg),
			flushSnapshot: () => this.flushSnapshot(),
			isDisposed: () => this.disposed,
			pushModels: async () => this.listModels(),
		});

		this.files = new FilesService({
			emit: (msg) => this.send(msg),
			isDisposed: () => this.disposed,
			getCwd: () => this.cwd,
			getActiveCwd: () => this.cwd,
			getUploadMaxBytes: () => uploadLimitBytes(this.stateStore?.getSettings(this.clientId) ?? {}, "workspace"),
		});

		this.terminals = new TerminalManager(
			(msg) => this.send(msg),
			() => this.cwd,
			() => this.getLang(),
			"client",
		);

		// 面板装配单源（`server/background-panel.ts`）：job 行 + 插件行一次装好、清理定时器随构造起跳。
		// 没有任务服务时（独立测试）用空行替身（job 行这一支为空）。
		this.bg = createBackgroundPanel({
			clientId: this.clientId,
			tasks: this.backgroundTasks ?? EMPTY_PANEL_TASKS,
			emit: (msg) => this.send(msg),
			flushSnapshot: () => this.flushSnapshot(),
			isDisposed: () => this.disposed,
			pluginTasks: () => [],
			cleanupMinutes: () => this.stateStore?.getSettings(this.clientId)?.bgAutoCleanupMin ?? 0,
		});

		const existing = this.store.listConversations(this.cwd);
		if (existing.length > 0) {
			for (const conv of existing) {
				this.conversations.set(conv.id, conv);
			}
			// 开局别默默落进别的页面正在用的那条（universal 席位的会话历史是共享的，最新那条常常正被别人
			// 写着：直接落上去就是两个 writer）。有没人用的就落它，全被占着就开一条空对话——
			// 「另一处」行里能看到被占的那条，需要时再接手。
			const free = existing.find((c) => !c.isSubagent && !opts.isHeldElsewhere?.(c.id));
			if (free) {
				this.conversationDrivers.set(free.id, this.driver);
				this.activateConversation(free);
			} else {
				const initialConv = this.createEmptyConversation("新对话");
				this.conversationDrivers.set(initialConv.id, this.driver);
				this.activateConversation(initialConv);
			}
		} else {
			const initialConv = this.createEmptyConversation("新对话");
			this.conversationDrivers.set(initialConv.id, this.driver);
			this.activateConversation(initialConv);
		}

		if (typeof this.stateStore?.remember === "function" && this.cwd) {
			this.stateStore.remember(this.clientId, this.cwd, { promote: false, clearTombstone: false });
		}

		// 判据是引擎身份，不是类：codex 引擎跑 ACP 驱动，`instanceof` 那套已随传输删除。
		if (this.engine === "codex") {
			void probeCodex()
				.then((probe) => {
					if (!probe.available && !this.disposed)
						this.emitNotice(
							"warning",
							"Codex CLI 未安装，请运行 npm i -g @openai/codex 并完成 codex login。",
							"Codex CLI not found; run npm i -g @openai/codex and codex login.",
						);
				})
				.catch(() => {});
		}

		// 判据是**引擎身份**（claude-code），不是类。ACP 适配器跑的仍是本机 `claude` CLI，
		// 缺了要当场说，而不是等第一次开题才失败。
		if (this.engine === "claude") {
			void probeClaudeCode().then((probe) => {
				if (this.disposed) return;
				if (!probe.installed) {
					this.emitNotice(
						"warning",
						"未检测到全局安装的 Claude Code CLI。请在终端执行 npm i -g @anthropic-ai/claude-code 安装并运行 claude 登录。",
						"Claude Code CLI not found; run: npm i -g @anthropic-ai/claude-code and log in with claude.",
					);
					return;
				}
				// 适配器缺了不报错，但会静默 npm i -g（最长 180s）：先给一句话，别让第一条消息像卡死。
				if (!hasClaudeAcpAdapter()) {
					this.emitNotice(
						"info",
						"未检测到 Claude ACP 适配器：首次发消息时会自动执行 npm i -g @agentclientprotocol/claude-agent-acp（可能需数分钟）。也可以先手动安装。",
						"Claude ACP adapter not found: the first message will run npm i -g @agentclientprotocol/claude-agent-acp (may take a few minutes). You can install it manually instead.",
					);
				}
			});
		}
	}

	private seedBuiltinModels(models: ReadonlyArray<{ id: string; name: string }>): void {
		for (const d of models) {
			const canonicalId = `${this.driver.id}/${d.id}`;
			const entry = { id: d.id, name: d.name, provider: this.driver.id, vision: true };
			this.modelsMap.set(canonicalId, entry);
			this.modelsMap.set(d.id, entry);
		}
	}

	private resolveCurrentModelInfo(): { id: string; name: string; provider: string; vision: boolean } {
		const found = this.modelsMap.get(this.currentModel);
		if (found) return found;

		if (this.currentModel.includes("/")) {
			const slash = this.currentModel.indexOf("/");
			const provider = this.currentModel.slice(0, slash);
			const bareId = this.currentModel.slice(slash + 1);
			return {
				id: bareId,
				name: bareId,
				provider,
				vision: true,
			};
		}

		return {
			id: this.currentModel,
			name: this.currentModel,
			provider: this.driver.id,
			vision: true,
		};
	}

	private resolveCurrentModelContextMeta(): {
		contextWindow: number;
		source: "discovered" | "override" | "unknown";
	} {
		const { providers } = readModelsJson(this.agentDir);
		for (const p of Object.values(providers)) {
			if (Array.isArray(p.models)) {
				for (const m of p.models) {
					const row = m as Record<string, unknown>;
					if (
						typeof row.id === "string" &&
						(row.id === this.currentModel || this.currentModel.endsWith(`/${row.id}`))
					) {
						if (typeof row.contextWindow === "number" && row.contextWindow > 0) {
							return { contextWindow: row.contextWindow, source: "override" };
						}
					}
				}
			}
		}
		const mapped = this.modelsMap.get(this.currentModel);
		if (mapped && typeof mapped.contextWindow === "number" && mapped.contextWindow > 0) {
			return {
				contextWindow: mapped.contextWindow,
				source: mapped.contextWindowSource ?? "discovered",
			};
		}
		const runtime = this.runtimeContextWindows.get(this.currentModel);
		if (typeof runtime === "number" && runtime > 0) {
			return { contextWindow: runtime, source: "discovered" };
		}
		return { contextWindow: 0, source: "unknown" };
	}

	/** 记下引擎报的真实窗口（只认引擎给的，不用本地推导值回填，免得自证循环）。 */
	private noteRuntimeContextWindow(contextWindow: number | undefined): void {
		if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
		if (this.runtimeContextWindows.get(this.currentModel) === contextWindow) return;
		this.runtimeContextWindows.set(this.currentModel, contextWindow);
	}

	/**
	 * 结算一回合的成本（USD）：通用底座里唯一的成本出口。
	 *
	 * 口径由引擎自己的 `computeTurnCost` 定：默认「引擎报什么算什么」（累计读数取差分），
	 * 只报 token 的引擎覆盖它按自家价目表算。差分基线按对话存（引擎的累计读数每对话一条）。
	 */
	private settleTurnCost(
		conv: UniversalConversation,
		driver: BaseAgentDriver,
		meta: AgentTurnMeta | undefined,
	): number {
		const input = {
			usage: meta?.usage,
			reading: { usd: meta?.costUSD ?? meta?.usage?.costUSD, basis: meta?.usage?.costBasis },
			spentUSD: conv.stats?.cost ?? 0,
			lastCumulativeUSD: this.costBaselines.get(conv.id),
		};
		// 测试里的假驱动可能没有这个方法（不是真 `BaseAgentDriver`），退回同一份纯函数。
		const compute = typeof driver.computeTurnCost === "function" ? driver.computeTurnCost.bind(driver) : turnCostOf;
		const result = compute(input);
		if (typeof result.lastCumulativeUSD === "number") this.costBaselines.set(conv.id, result.lastCumulativeUSD);
		return result.costUSD;
	}

	/** 对话统计的零值：新建对话 / 回合结束兜底 / 子代理会话共用这一个构造点。 */
	private emptyStats(contextWindow = this.resolveCurrentModelContextWindow()): UniversalConversationStats {
		return {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow, percent: null },
		};
	}

	private ensureStats(conv: UniversalConversation): UniversalConversationStats {
		conv.stats ??= this.emptyStats();
		return conv.stats;
	}

	/**
	 * 上下文占用的唯一写法：引擎给「已用 / 窗口」，百分比只在这里算。
	 * 回合结束（`finalizeTurn`）与回合进行中（`onUsageUpdate`）走同一支。
	 */
	private applyContextUsage(
		conv: UniversalConversation,
		tokens: number | null,
		contextWindow?: number,
		source?: ContextWindowSource,
	): void {
		this.noteRuntimeContextWindow(contextWindow);
		const stats = this.ensureStats(conv);
		const win = contextWindow ?? stats.contextUsage.contextWindow ?? this.resolveCurrentModelContextWindow();
		stats.contextUsage = {
			tokens,
			contextWindow: win,
			percent: contextUsagePercent(tokens, win),
			contextWindowSource:
				source ?? stats.contextUsage.contextWindowSource ?? this.resolveCurrentModelContextMeta().source,
		};
	}

	private resolveCurrentModelContextWindow(): number {
		return this.resolveCurrentModelContextMeta().contextWindow;
	}

	private get activeConv(): UniversalConversation {
		let conv = this.conversations.get(this.activeConvId);
		if (!conv) {
			conv = this.createEmptyConversation("新对话");
			this.activeConvId = conv.id;
			this.conversations.set(conv.id, conv);
		}
		return conv;
	}

	private createEmptyConversation(title: string, ephemeral = false): UniversalConversation {
		const now = Date.now();
		return {
			id: `uconv-${now}-${randomUUID().slice(0, 8)}`,
			cwd: this.cwd,
			title,
			createdAt: now,
			updatedAt: now,
			messages: [],
			isEphemeral: Boolean(ephemeral),
			stats: this.emptyStats(),
		};
	}

	private freshDriver(cwd: string): BaseAgentDriver | null {
		if (this.driverFactory) return this.driverFactory(cwd);
		try {
			return new (this.driver.constructor as new (cwd: string) => BaseAgentDriver)(cwd);
		} catch {
			return null;
		}
	}

	private configureDriver(driver: BaseAgentDriver): void {
		void Promise.resolve(driver.setModel?.(this.currentModel)).catch(() => {});
		driver.setThinkingLevel?.(this.thinkingLevel);
	}

	private conversationDriver(conv: UniversalConversation): BaseAgentDriver {
		const existing = this.conversationDrivers.get(conv.id);
		if (existing) return existing;
		const cwd = conv.cwd ?? this.cwd;
		const driver = this.freshDriver(cwd) ?? this.driver;
		this.configureDriver(driver);
		// 换 / 新建驱动时把每对话一份的模式状态补上：驱动是按对话造的，不补就是“切回来就忘了”。
		driver.setPlanMode?.(conv.planMode === true);
		driver.setDelegateMode?.(conv.delegateMode === true);
		this.conversationDrivers.set(conv.id, driver);
		return driver;
	}

	attachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.add(send);
		this.detachGraceExpired = false;
		this.clearDetachGrace();
		this.pushClaudePermission();
		this.pushSettings();
		void this.pushSlashCommands();
		const defModel = this.stateStore?.getDefaultModel(this.engine);
		send({ type: "default_model", modelId: defModel || null });
		this.send({ type: "terminal_list", scope: "conversation", conversationId: this.activeConvId, terminals: [] });
		this.bg.push();
		if (!this.modelsListed) {
			void this.listModels().catch(() => {});
		}
		void this.refreshSessions();
		void this.pushProjects();
		// 新 sink 没有基线，第一帧本来就是全量；不必（也不该）拿 `force` 把全场都顶成整包。
		this.flushSnapshot();
		this.pushQuestionQueue();
		this.uiBridge.syncCurrent(); // 新 sink 没有基线：把当前这一屏的 statuses / widgets 补一遍（纯投影）
	}

	detachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.delete(send);
		if (this.sinks.size > 0 || this.disposed) return;
		// A refresh closes the old socket and reconnects a moment later. Keep pending
		// interactions answerable for a short grace instead of denying them immediately.
		this.armDetachGrace();
	}

	private armDetachGrace(): void {
		this.clearDetachGrace();
		this.detachGraceExpired = false;
		this.detachGraceTimer = setTimeout(() => {
			this.detachGraceTimer = null;
			if (this.disposed || this.sinks.size > 0) return;
			this.detachGraceExpired = true;
			this.denyPendingApprovals("no attached client");
			this.cancelPendingQuestions("no attached client");
		}, DETACHED_CLIENT_GRACE_MS);
		this.detachGraceTimer.unref?.();
	}

	private clearDetachGrace(): void {
		if (this.detachGraceTimer) clearTimeout(this.detachGraceTimer);
		this.detachGraceTimer = null;
	}

	/** No sink right now, but the last disconnect is still inside the grace window. */
	private canWaitForDetachedClient(): boolean {
		return this.sinks.size === 0 && this.detachGraceTimer !== null && !this.detachGraceExpired && !this.disposed;
	}

	private cancelPendingQuestions(reason: string): void {
		const conversations = new Set(this.askWaiter.list().map((item) => item.conversationId));
		for (const conversationId of conversations) this.askWaiter.cancelConversation(conversationId, reason);
	}

	/**
	 * Pending engine approvals projected into the snapshot. A full snapshot is one of the
	 * things that used to wipe the approval dialog; keeping them in the state makes every
	 * snapshot (attach, new_chat, switch_session, takeover) restore the dialog by itself.
	 */
	private pendingApprovalsForSnapshot(conversationId: string): UiToolApproval[] {
		const out: UiToolApproval[] = [];
		for (const entry of this.pendingApprovals.values()) {
			if (entry.conversationId && entry.conversationId !== conversationId) continue;
			const frame = entry.frame;
			out.push({
				id: frame.id,
				toolCallId: frame.toolCallId,
				toolName: frame.toolName,
				params: frame.params,
				reason: frame.reason,
				reasonEn: frame.reasonEn,
				...(frame.conversationId ? { conversationId: frame.conversationId } : {}),
				...(frame.conversationTitle ? { conversationTitle: frame.conversationTitle } : {}),
				...(frame.scopeless ? { scopeless: true } : {}),
				...(frame.argsEditable ? { argsEditable: true } : {}),
			});
		}
		return out;
	}

	sinkCount(): number {
		return this.sinks.size;
	}

	private askUserForConversation(conversationId: string): AskUserPort {
		return {
			askUser: async (questions, signal): Promise<QuestionResult> => {
				// During a refresh gap the question is queued (and re-pushed on attach); only a
				// session that never had a client fails fast.
				if (this.sinks.size === 0 && !this.canWaitForDetachedClient()) {
					return { cancelled: true, reason: "No attached client" };
				}
				if (this.stateStore?.getSettingsSnapshot(this.clientId)?.questionnaireEnabled === false)
					return { cancelled: true, reason: "Questionnaire disabled" };
				const timeoutSeconds = this.stateStore?.getSettingsSnapshot(this.clientId)?.questionTimeoutSeconds ?? 0;
				if (timeoutSeconds <= 0) return this.askWaiter.askUser(questions, signal, conversationId);
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
				timer.unref?.();
				try {
					const result = await this.askWaiter.askUser(
						questions,
						AbortSignal.any([signal, controller.signal]),
						conversationId,
					);
					return controller.signal.aborted ? { status: "timed_out", timed_out: true } : result;
				} finally {
					clearTimeout(timer);
				}
			},
		};
	}

	private pushQuestionQueue(): void {
		if (this.disposed) return;
		const questions: UiQueuedQuestion[] = this.askWaiter.list().map((item) => {
			const conv = this.conversations.get(item.conversationId);
			return {
				...item,
				owner: this.clientId,
				createdAt: this.questionCreatedAt.get(item.id) ?? Date.now(),
				audience: "user",
				...(conv?.cwd ? { cwd: conv.cwd } : {}),
			};
		});
		this.send({ type: "question_queue", questions });
	}

	resolveQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): boolean {
		return this.askWaiter.answer(id, answers, cancelled, cancelReason);
	}

	async answerQuestion(
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void> {
		this.resolveQuestion(id, answers, cancelled, cancelReason);
	}

	private send(msg: ServerMessage): void {
		for (const sink of this.sinks) {
			try {
				sink(msg);
			} catch {}
		}
	}

	flushSnapshot(forceFull = false): void {
		if (this.disposed) return;
		this.pushSnapshot(this.nextSnapshotState(), forceFull);
	}

	/**
	 * 应答一次「把状态给我」：请求是 per-connection 的，只给提出请求的那个 sink 出帧，
	 * 并按它自报的 `since` 判增量（不信任 `since`：对不上就回全量）。
	 */
	respondWithSnapshot(send: (msg: ServerMessage) => void, options: { since?: number; force?: boolean } = {}): void {
		if (this.disposed) return;
		const state = this.nextSnapshotState();
		// 没报 `since` = 客户端声明「我手上没有状态」：这一帧必须真发全量。
		const force = options.force ?? options.since === undefined;
		if (this.snapshots.pushTo(send, snapshotProductOf(state), { ...options, force }) === null)
			this.pushSnapshot(state, force);
	}

	/** 出帧：全量 / 增量的判定与拼帧都在闸里（每 sink 一份基线），这里只报「这一帧是什么内容」。 */
	private pushSnapshot(state: UiState, forceFull: boolean): void {
		this.snapshots.push(snapshotProductOf(state), { force: forceFull });
	}

	private nextSnapshotState(): UiState {
		this.rev++;
		this.version++;

		const conv = this.activeConv;
		const curModel = this.resolveCurrentModelInfo();
		const ctxMeta = this.resolveCurrentModelContextMeta();
		const win = ctxMeta.contextWindow;
		const convStats = conv.stats ?? {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: win, percent: null, contextWindowSource: ctxMeta.source },
		};
		// 出帧这一层只做「换成当前模型的窗口」：窗口来源在 `applyContextUsage` 落过一次，百分比走单源算法。
		const contextUsage = {
			...convStats.contextUsage,
			contextWindow: win,
			contextWindowSource: convStats.contextUsage.contextWindowSource ?? ctxMeta.source,
			percent: contextUsagePercent(convStats.contextUsage.tokens, win),
		};
		// 帧里的 `messages` 必须是**出帧那一刻**的快照（`conv.messages` 会继续长，模块外可能延后序列化）。
		const activeTurn = this.activeTurns.get(conv.id);
		const messages =
			activeTurn && activeTurn.pendingToolResults.length > 0
				? [...conv.messages, ...activeTurn.pendingToolResults]
				: [...conv.messages];
		const pendingQuestion = this.askWaiter.pendingForSnapshot(conv.id)[0];
		const state: UiState = {
			clientId: this.clientId,
			cwd: this.cwd,
			sessionId: conv.id,
			sessionFile: conv.id,
			conversationId: conv.id,
			rev: this.rev,
			messages,
			streamingMessage: activeTurn?.streamingMessage ?? null,
			isStreaming: Boolean(activeTurn),
			turnTiming: conv.turnTiming ?? null,
			compaction: activeTurn?.compaction
				? { reason: activeTurn.compaction.reason, startedAt: activeTurn.compaction.startedAt }
				: null,
			isEphemeral: Boolean(conv.isEphemeral),
			readOnly: Boolean(conv.subagentReadOnly),
			draft: this.sessionDrafts.get(conv.id) ?? null,
			model: {
				id: curModel.id,
				name: curModel.name,
				provider: curModel.provider,
				vision: curModel.vision,
			},
			thinkingLevel: this.thinkingLevel,
			availableThinkingLevels:
				typeof this.driver.getSupportedThinkingLevels === "function"
					? this.driver.getSupportedThinkingLevels(this.currentModel)
					: [...THINKING_LEVELS],
			queue: {
				steering: activeTurn?.steeringQueue.map((q) => q.text) ?? [],
				followUp: activeTurn?.followUpQueue.map((q) => q.text) ?? [],
				entries: {
					steering: toQueuedPromptItems(activeTurn?.steeringQueue ?? []),
					followUp: toQueuedPromptItems(activeTurn?.followUpQueue ?? []),
				},
			},
			tools: [],
			version: this.version,
			engineCapabilities: this.engineCapabilities(),
			sandbox: this.sandboxes.getByCwd(this.cwd) ?? null,
			worktree: this.worktreeInfo,
			workspaceRoots: this.stateStore?.getWorkspaceRoots(this.clientId, this.cwd) ?? [],
			actionSuggestions: this.markerSvc.getActionSuggestions(conv.id) ?? null,
			plan: this.planStore.getPlan(conv.id, conv.id),
			planMode: conv.planMode === true,
			delegateMode: conv.delegateMode === true,
			delegateConvId: conv.delegateConvId ?? null,
			pendingQuestion: pendingQuestion
				? { ...pendingQuestion, conversationId: conv.id, conversationTitle: conv.title }
				: null,
			pendingApprovals: this.pendingApprovalsForSnapshot(conv.id),
			subagentHandoffs: this.subagentHandoffs.length > 0 ? [...this.subagentHandoffs] : undefined,
			piConfigured: true,
			piAgentInstalled: true,
			modelDiscovery: (
				this.driver as {
					getDiscoveryState?: () =>
						{ status: "ok" | "stale" | "error" | "empty"; updatedAt?: number; error?: string } | undefined;
				}
			).getDiscoveryState?.(),
			stats: {
				totalMessages: conv.messages.length,
				tokens: convStats.tokens,
				cost: convStats.cost,
				contextUsage,
			},
		};
		return state;
	}

	getCapabilities() {
		return this.engineCapabilities();
	}

	/**
	 * 能力位只有**一个**写者：驱动自己。
	 *
	 * 曾经这里还折了第二层（会话级 `steeringUnsupported`），但「适配器有没有 steering 通道」
	 * 是安装级事实、归驱动持有；会话再存一份就成了两个真相，谁先写谁生效、作用域还对不上
	 * （driver 是每对话一份）。能力位的推导链现在是 `initialize` 广告 → 驱动 `getEngineCapabilities()`。
	 */
	private engineCapabilities(): AgentEngineCapabilities {
		return this.driver.getEngineCapabilities?.() ?? DEFAULT_UNIVERSAL_CAPABILITIES;
	}

	private scheduleThrottledSnapshot(forceFull = false): void {
		this.pendingFullFrame ||= forceFull;
		if (this.snapshotTimer) return;
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = null;
			const force = this.pendingFullFrame;
			this.pendingFullFrame = false;
			this.flushSnapshot(force);
		}, SNAPSHOT_INTERVAL_MS);
	}

	/** 还没被命名的空白对话（跨页「另一处」行要不要透出，与左栏同一口径：单源在 `conversation-rows`）。 */
	static isDefaultTitle(title?: string): boolean {
		return isDefaultConversationTitle(title);
	}

	private static hasHistoryRow(c: UniversalConversation): boolean {
		return (
			(!c.isSubagent || !c.isEphemeral) &&
			(c.messages.length > 0 || Boolean(c.pinned) || !UniversalSession.isDefaultTitle(c.title))
		);
	}

	setEngineActive(active: boolean): void {
		if (this.engineActive === active) return;
		this.engineActive = active;
		if (!this.disposed) this.emitConversations();
	}

	activeConversationId(): string {
		return this.activeConvId;
	}

	/**
	 * 本席位当下**持有**的对话（内存里那些）：跨页「另一处」行与过户的来源清单。
	 * 只读投影：调用方不得改返回的对象。
	 */
	heldConversations(): readonly UniversalConversation[] {
		return [...this.conversations.values()];
	}

	/** 这条会话在内存里还有活回合（正在跑 / 子代理还在流）。 */
	heldConversationStreaming(convId: string): boolean {
		const conv = this.conversations.get(convId);
		return Boolean(conv && (this.activeTurns.has(conv.id) || conv.subagentStreaming));
	}

	/** 卡在这条会话上的问卷标题（有它就连空白对话也得在「另一处」里透出来）。 */
	heldQuestionTitle(convId: string): string | undefined {
		return this.askWaiter.pendingForSnapshot(convId)[0]?.questions[0]?.question;
	}

	/** 这条会话上此刻有没有等回答的问卷。 */
	heldConversationHasQuestion(convId: string): boolean {
		return this.askWaiter.pendingForSnapshot(convId).length > 0;
	}

	/** 让本席位的对话列表重推一次（别处过户后，各页的「另一处」行跟着刷新）。 */
	republishConversations(): void {
		if (this.disposed) return;
		this.emitConversations();
	}

	/**
	 * 接手一条**已从原席位放手**的对话：优先用内存里那份，否则从同一份会话存储读回来。
	 * 只接同项目的：跨项目接手要迁整条项目态（`setCwd`），不在过户这条路径上做。
	 */
	async adoptHeldConversation(convId: string): Promise<boolean> {
		if (this.disposed) return false;
		const conv = this.conversations.get(convId) ?? this.store.loadConversation(this.cwd, convId);
		if (!conv) return false;
		if (normalizePathKey(conv.cwd ?? this.cwd) !== normalizePathKey(this.cwd)) return false;
		conv.cwd = conv.cwd ?? this.cwd;
		this.activateConversation(conv);
		this.emitConversations();
		this.flushSnapshot(true);
		void this.refreshSessions();
		return true;
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		if (opts?.clientId && opts.clientId !== this.clientId) return null;
		const conv = this.conversations.get(this.activeConvId);
		if (!conv) return null;
		const stats = conv.stats;
		return {
			clientId: this.clientId,
			conversationId: conv.id,
			isSubagent: Boolean(conv.isSubagent),
			sessionId: conv.driverSessionId ?? conv.id,
			title: conv.title,
			model: this.currentModel,
			engine: this.engine,
			at: conv.updatedAt,
			isStreaming: this.activeTurns.has(conv.id),
			messages: this.getMessagesOfConversation(conv.id) ?? [],
			streamingMessage: this.activeTurns.get(conv.id)?.streamingMessage ?? null,
			stats: {
				totalMessages: conv.messages.length,
				tokens: {
					input: stats?.tokens.input ?? 0,
					output: stats?.tokens.output ?? 0,
					total: stats?.tokens.total ?? 0,
				},
				cost: stats?.cost ?? 0,
			},
		};
	}

	getMessagesOfConversation(convId: string): UiMessage[] | undefined {
		if (!convId) return undefined;
		const conv = this.resolveConversationAcrossProjects(convId).conv;
		if (!conv) return undefined;
		const pending = this.activeTurns.get(conv.id)?.pendingToolResults;
		return pending && pending.length > 0 ? [...conv.messages, ...pending] : [...conv.messages];
	}

	async submitPrompt(req: {
		text: string;
		attachments?: PromptAttachment[];
		queue?: boolean;
		clientId?: string;
	}): Promise<void> {
		await this.prompt(req.text, req.attachments, req.queue, this.activeConv, "", req.clientId);
	}

	async prompt(
		text: string,
		attachments?: PromptAttachment[],
		_queue?: boolean,
		targetConv = this.activeConv,
		rebuiltContext = "",
		clientId?: string,
	): Promise<void> {
		const targetCwd = targetConv.cwd ?? this.cwd;
		if (targetConv.subagentReadOnly) {
			this.emitNotice(
				"warning",
				"子代理会话是只读的：请回到父对话继续操作",
				"Subagent conversations are read-only; continue from the parent conversation.",
			);
			return;
		}
		// 审查者模式：用户请求转给常驻执行对话，本对话不跑模型（与 pi 侧同序：计划模式优先）。
		if (this.maybeDispatchToDelegate(targetConv, text)) return;
		assertEngineWorkspaceSupported(this.sandboxes, targetCwd, this.engine);
		if (this.switchingProject || this.disposed || this.conversationAborts.has(targetConv.id)) return;
		const activeTurn = this.activeTurns.get(targetConv.id);
		if (activeTurn) {
			if (_queue === true) {
				const entry = createQueuedEntry(text, { clientId, attachments });
				activeTurn.followUpQueue.push(entry);
				this.flushSnapshot();
				this.emitNotice(
					"info",
					"已加入排队，将在当前回复生成完成后自动发送",
					"Queued — will send after current response settles",
				);
				return;
			}
			// 怎么投是纯函数的事（`planLiveDelivery`）：这里只做三件副作用——真注入、入插队队列、
			// 或中断重发。加引擎只改输入、不改分支。
			const liveInput = {
				isSlash: Boolean(parseSlash(text)),
				injectPreempts: activeTurn.driver.steerPreempts,
				pendingToolCalls: activeTurn.pendingToolCalls,
				steerQueueDepth: activeTurn.steeringQueue.length,
				followUpQueueDepth: activeTurn.followUpQueue.length,
				steeringInFlight: activeTurn.steeringInFlight,
			};
			let effectivePlan: LiveDeliveryPlan = planLiveDelivery({
				...liveInput,
				canInject: canSteerTurn(activeTurn),
			});
			let turnStillActive = true;
			if (effectivePlan === "inject") {
				if (await this.steerActiveTurn(activeTurn, text, attachments)) return;
				// 注入没成：如果 await 期间原回合已经自然收口，不再对已结束回合 abort，直接顺延开新一轮。
				turnStillActive = this.activeTurns.get(targetConv.id) === activeTurn;
				if (turnStillActive) {
					effectivePlan = planLiveDelivery({
						isSlash: liveInput.isSlash,
						injectPreempts: activeTurn.driver.steerPreempts,
						pendingToolCalls: activeTurn.pendingToolCalls,
						steerQueueDepth: activeTurn.steeringQueue.length,
						followUpQueueDepth: activeTurn.followUpQueue.length,
						steeringInFlight: activeTurn.steeringInFlight,
						canInject: false,
					});
				}
			}
			if (turnStillActive) {
				if (effectivePlan === "enqueue-steer") {
					const entry = createQueuedEntry(text, { clientId, attachments });
					activeTurn.steeringQueue.push(entry);
					this.flushSnapshot();
					this.emitNotice(
						"info",
						"工具执行中：已插队，将在当前工具结束后立即处理",
						"Tool running: steered — will run right after current tool finishes",
					);
					return;
				}
				this.emitNotice(
					"info",
					"正在插队，中断当前生成并提交新问题...",
					"Steering: aborting current turn and submitting prompt...",
				);
				await this.abortConversation(targetConv.id);
			}
		}
		// A historical conversation may still be replaying its native children; the
		// transient ACP run owns the driver, so wait instead of failing "already running".
		const pendingReplay = this.acpReplay.promises.get(targetConv.id);
		if (pendingReplay) {
			try {
				await pendingReplay;
			} catch {}
			if (this.disposed || this.conversationAborts.has(targetConv.id)) return;
		}

		const slash = parseSlash(text);
		if (slash) {
			if (slash.name === "subagent" || slash.name.startsWith("subagent:")) {
				const lang = this.lang === "zh" ? "zh" : "en";
				const parsed = parseSubagentSlash(slash.name, slash.args, lang);
				if ("error" in parsed) {
					// `parsed.error` 已经是当前语言的可行动提示（含用法），不再拼第二份文案。
					this.emitNotice("warning", parsed.error, parsed.error);
					return;
				}
				try {
					const { convId } = await this.spawnSubagent(
						parsed.prompt,
						parsed.type,
						targetCwd,
						parsed.template,
						parsed.model,
						undefined,
						parsed.persist,
					);
					// Record the dispatch itself: `/subagent …` is a task instruction, not a pure
					// settings command, so without it the transcript shows a subagent appearing
					// out of nowhere (and the notice above is transient).
					const dispatchNow = Date.now();
					const dispatchConv = targetConv;
					if (dispatchConv) {
						dispatchConv.messages.push({
							id: `u-${dispatchNow}-${randomUUID().slice(0, 6)}`,
							role: "user",
							content: [{ type: "text", text }],
							timestamp: dispatchNow,
						});
						dispatchConv.updatedAt = dispatchNow;
						if (!dispatchConv.isEphemeral) {
							await this.store.saveConversation(targetCwd, dispatchConv);
						}
						this.flushSnapshot();
					}
					this.emitNotice(
						"info",
						`已派发子代理（ID: ${convId.slice(0, 8)}），可在左侧对话列表查看其流式进展`,
						`Spawned subagent (${convId.slice(0, 8)}). Track its progress in the left conversation list`,
					);
				} catch (err: unknown) {
					const msg = err instanceof Error ? err.message : String(err);
					this.emitNotice("error", `派发子代理失败: ${msg}`, `Failed to spawn subagent: ${msg}`);
				}
				return;
			}
			if (slash.name.startsWith("skill:")) {
				const skillName = slash.name.slice(6);
				const skills = await this.collectUniversalSkills(targetCwd);
				const found = skills.find(
					(s) =>
						s.name.toLowerCase() === skillName.toLowerCase() ||
						`skill:${s.name}`.toLowerCase() === slash.name.toLowerCase(),
				);
				if (found) {
					const instruction = readSkillInstruction(found.filePath);
					const skillPrompt = instruction
						? `[Skill: ${found.name}]\n${instruction}\n\n[User Prompt]\n${slash.args || "执行此技能"}`
						: slash.args || text;
					return this.prompt(skillPrompt, attachments, _queue, targetConv, rebuiltContext);
				}
			}
			// Native CLI commands (e.g. Claude Code's /compact, /init, skills) go to the engine verbatim.
			if (!this.conversationDriver(targetConv).handlesNativeSlashCommand?.(slash.name)) {
				const handled = await this.slash.exec(slash.name, slash.args);
				if (handled) return;
			}
		}

		if (
			this.switchingProject ||
			this.disposed ||
			this.conversationAborts.has(targetConv.id) ||
			this.activeTurns.has(targetConv.id)
		)
			return;
		if (typeof this.stateStore?.remember === "function") this.stateStore.remember(this.clientId, targetCwd);
		void this.pushProjects().catch(() => {});
		const driver = this.conversationDriver(targetConv);
		const runId = `ur-${randomUUID()}`;
		const turn: ActiveUniversalTurn = {
			conv: targetConv,
			cwd: targetCwd,
			driver,
			streamingMessage: null,
			streamingThinking: "",
			streamingText: "",
			streamingBlockRaw: "",
			markerText: "",
			steeringInFlight: false,
			pendingToolResults: [],
			steeringQueue: [],
			followUpQueue: [],
			pendingToolCalls: 0,
			runId,
			turnTimer: new PluginTurnTimer((event) => this.onRunEvent?.(event), {
				conversationId: targetConv.id,
				clientId: this.clientId,
				sessionId: targetConv.driverSessionId,
			}),
			abortController: new AbortController(),
			manualCompact: /^\/compact(?:\s|$)/i.test(text.trim()),
		};
		this.activeTurns.set(targetConv.id, turn);
		startTurnTiming(targetConv);
		const conv = targetConv;
		const isCurrent = () => this.activeTurns.get(conv.id) === turn && !this.disposed;
		// Reachability for native-subagent traffic is **connection-scoped**, not turn-scoped:
		// a background child may keep running after `finalizeTurn` removed the turn. It only
		// requires that the conversation (and the host) is still alive.
		const isReachable = () => !this.disposed && this.conversations.has(conv.id);
		const now = Date.now();

		try {
			const availableSkills = await this.collectUniversalSkills(turn.cwd);
			if (!isCurrent()) return;
			const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
			const effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
				clientId: this.clientId,
				dataDir: this.dataDir,
				maxInlineImageBytes: driver.maxInlineImageBytes,
			});
			const finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);

			const hasNoUserMessages = !conv.messages.some((m) => m.role === "user");
			if (UniversalSession.isDefaultTitle(conv.title) && hasNoUserMessages && text.trim()) {
				const trimmed = text.trim().replace(/\s+/g, " ");
				const cleanTitle = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed;
				conv.title = cleanTitle;
				if (this.stateStore) {
					this.stateStore.saveSessionTitle(turn.cwd, conv.id, cleanTitle);
				}
				if (!conv.isEphemeral) {
					await this.store.saveConversation(turn.cwd, conv);
				}
				void this.refreshSessions();
			}

			const effectiveRebuiltContext =
				rebuiltContext ||
				(!conv.driverSessionId && conv.pendingContextRebuild && conv.messages.length > 0
					? buildRebuiltContext(conv.messages)
					: "");
			if (conv.pendingContextRebuild) conv.pendingContextRebuild = false;

			const userMsg: UiMessage = {
				id: `u-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text }],
				timestamp: now,
			};
			conv.messages.push(userMsg);

			if (effectiveAttachments.length > 0) {
				const attCards = createAttachmentUiMessages(effectiveAttachments, now);
				for (const card of attCards) {
					conv.messages.push(card);
				}
			}

			conv.updatedAt = now;
			if (!conv.isEphemeral) {
				await this.store.saveConversation(turn.cwd, conv);
			}

			this.sessionDrafts.delete(conv.id);
			this.emitConversations();

			if (conv.driverSessionId) {
				await driver.resumeSession(conv.driverSessionId);
				if (!isCurrent()) return;
			} else {
				const sid = await driver.createSession();
				if (!isCurrent()) return;
				conv.driverSessionId = sid;
				if (!conv.isEphemeral) {
					await this.store.saveConversation(turn.cwd, conv);
				}
			}

			const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
			turn.streamingMessage = {
				id: assistantMsgId,
				role: "assistant",
				content: [],
				timestamp: now,
				model: this.currentModel,
			};

			this.flushSnapshot();

			this.onRunEvent?.({
				type: "run_start",
				conversationId: conv.id,
				clientId: this.clientId,
				sessionId: conv.driverSessionId,
				runId,
				at: Date.now(),
			});
			turn.turnTimer.setSessionId(conv.driverSessionId);
			turn.turnTimer.start();

			/** Cards for the native children announced in this turn, by child session id. */
			const rootSubagentCards = new Map<string, AcpSubagentCard>();
			/**
			 * Card writes are turn-agnostic: before finalize they join the live assistant
			 * message; after the turn ended they land directly in the transcript, so a
			 * background child's prompt/completion still reaches its card.
			 */
			const appendRootBlock = (block: UiContentBlock): void => {
				if (turn.streamingMessage) {
					turn.streamingMessage.content.push(block);
					return;
				}
				conv.messages.push({
					id: `a-${Date.now()}-${randomUUID().slice(0, 6)}`,
					role: "assistant",
					content: [block],
					timestamp: Date.now(),
					model: this.currentModel,
				});
				if (!conv.isEphemeral) this.store.queueWrite(turn.cwd, conv);
				this.flushSnapshot();
			};
			const rootCardHost: AcpSubagentCardHost = {
				append: (block) => {
					appendRootBlock(block);
				},
				pushResult: (message) => {
					if (this.activeTurns.get(conv.id) === turn) {
						turn.pendingToolResults.push(message);
						return;
					}
					conv.messages.push(message);
					if (!conv.isEphemeral) this.store.queueWrite(turn.cwd, conv);
					this.flushSnapshot();
				},
				touch: () => this.flushSnapshot(),
			};
			const settleAcpSubagents = (reason?: string) => {
				for (const card of rootSubagentCards.values()) card.finishUnknown(reason);
				markAcpSubagentDescendantsUnknown(this.acpHost(), conv.id, reason);
			};
			turn.settleSubagents = settleAcpSubagents;

			const sink: AgentEventSink = {
				onSessionStarted: (sessionId) => {
					conv.driverSessionId = sessionId;
					turn.turnTimer.setSessionId(sessionId);
					if (!conv.isEphemeral) this.store.queueWrite(turn.cwd, conv);
				},
				onThinkingDelta: (delta: string) => {
					if (!delta) return;
					turn.modelRetries = undefined;
					turn.turnTimer.first();
					turn.streamingThinking += delta;
					if (!turn.streamingMessage) return;
					const lastBlock = turn.streamingMessage.content.at(-1);
					if (lastBlock?.type === "thinking") {
						lastBlock.thinking += delta;
					} else {
						turn.streamingMessage.content.push({ type: "thinking", thinking: delta });
					}
					this.emitDelta(turn, { type: "thinking_delta", delta });
					this.scheduleTurnCheckpoint(turn);
				},
				onTextDelta: (delta: string) => {
					if (delta) {
						turn.modelRetries = undefined;
						turn.turnTimer.first();
					}
					turn.streamingText += delta;
					if (!turn.streamingMessage) return;
					const lastBlock = turn.streamingMessage.content[turn.streamingMessage.content.length - 1];
					const hasMarker = turn.streamingBlockRaw.includes("[[") || delta.includes("[[");
					if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
						turn.streamingBlockRaw += delta;
						if (hasMarker) {
							(lastBlock as UiTextBlock).text = stripMarkers(turn.streamingBlockRaw, {
								stripTrailingIncomplete: true,
							});
							this.scheduleThrottledSnapshot();
							this.scheduleTurnCheckpoint(turn);
							return;
						}
						(lastBlock as UiTextBlock).text += delta;
					} else {
						turn.streamingBlockRaw = delta;
						const text = hasMarker ? stripMarkers(delta, { stripTrailingIncomplete: true }) : delta;
						turn.streamingMessage.content.push({ type: "text", text });
						if (hasMarker) {
							this.scheduleThrottledSnapshot();
							this.scheduleTurnCheckpoint(turn);
							return;
						}
					}
					this.emitDelta(turn, { type: "text_delta", delta });
					this.scheduleTurnCheckpoint(turn);
				},
				onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
					turn.modelRetries = undefined;
					turn.pendingToolCalls += 1;
					turn.turnTimer.first();
					if (!turn.streamingMessage) return;
					const displayToolName = unwrapInternalMcpToolName(toolName);
					const toolBlock: UiContentBlock = makeToolCallBlock(callId, displayToolName, args);
					turn.streamingMessage.content.push(toolBlock);
					this.flushSnapshot();
				},
				onToolArgs: (callId: string, args: Record<string, unknown>) => {
					if (applyToolCallArgs(turn.streamingMessage?.content, callId, args)) {
						this.scheduleThrottledSnapshot();
					}
				},
				onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
					// CLI 在工具结果后发起下一次模型请求；从此刻重新计首包。
					turn.pendingToolCalls = Math.max(0, turn.pendingToolCalls - 1);
					if (turn.pendingToolCalls === 0) {
						if (turn.turnTimer.isActive) turn.turnTimer.end();
						turn.turnTimer.start();
					}
					const toolMsg: UiMessage = {
						id: `t-${callId}`,
						role: "toolResult",
						toolCallId: callId,
						content: [{ type: "text", text: result.output ?? result.error ?? "" }],
						isError: Boolean(result.error),
						timestamp: Date.now(),
					};
					turn.pendingToolResults.push(toolMsg);
					this.scheduleThrottledSnapshot();
					this.checkpointTurn(turn);
				},
				onTurnComplete: (meta) => {
					this.finalizeTurn(turn, meta);
				},
				/**
				 * 引擎在回合中途报的上下文占用（ACP `usage_update`）。`onTurnComplete` 要等
				 * `session/prompt` 返回才到，一次长回合里底栏数字会一直冻在上一回合：手动
				 * `/compact` 之后看起来「没生效」，实际只是没刷新（issue #1082）。
				 */
				onUsageUpdate: (usage) => {
					if (usage.contextTokens === undefined) return;
					this.applyContextUsage(conv, usage.contextTokens, usage.contextWindow);
					this.scheduleThrottledSnapshot();
				},
				onCompactionUpdate: (update) => this.handleCompactionUpdate(turn, update),
				onCompactionSummaryChunk: (chunk) => this.handleCompactionSummaryChunk(turn, chunk),
				onPlanUpdate: (steps) => {
					this.updatePlan(steps, undefined, conv.id);
				},
				onPlanMarkdownUpdate: (markdown) => {
					this.updatePlanMarkdown(markdown, conv.id);
				},
				onRetry: (info) => {
					// 只是“还在动”的可见性：回合没结束，不能在这里 finalize。
					turn.modelRetries = { attempt: info.attempt, maxAttempts: info.maxRetries };
					const detail = info.errorMessage.length > 120 ? `${info.errorMessage.slice(0, 117)}…` : info.errorMessage;
					const seconds = Math.max(1, Math.round(info.delayMs / 1000));
					this.emitNotice(
						"info",
						`模型请求失败，${seconds} 秒后重试 (${info.attempt}/${info.maxRetries})：${detail}`,
						`Model request failed, retrying in ${seconds}s (${info.attempt}/${info.maxRetries}): ${detail}`,
					);
				},
				onError: (err) => {
					const errText = typeof err === "string" ? err : err.message;
					this.emitNotice("error", `执行出错: ${errText}`, `Execution error: ${errText}`);
					// 错误必须落进对话（与 pi 引擎同一形：assistant 错误气泡 + 分类投影），
					// 否则刷新后就只剩「停在最后一条工具结果」——那才是用户眼里的「静默停止」。
					this.attachTurnError(turn, errText);
					this.finalizeTurn(turn);
				},
				onSubagentReset: () => {
					rootSubagentCards.clear();
					dropDeferredAcpSettles(this.acpHost(), conv.id);
					removeAcpSubagentConversations(this.acpHost(), conv.id);
				},
				onSubagentSpawned: (info) => {
					const childConv = ensureAcpSubagentConversation(this.acpHost(), conv, info);
					let card: AcpSubagentCard | null = null;
					if (!info.replaying) {
						// Keep the card even after this turn finalized: a background child may be
						// announced or finish while the connection stays open.
						card = makeAcpSubagentCard(rootCardHost, childConv.id, info);
						rootSubagentCards.set(info.sessionId, card);
					}
					return createAcpSubagentSink(this.acpHost(), childConv, info, isReachable, card);
				},
				onSubagentMessage: (message) => {
					// The parent transcript is already in keel's store; replaying it would duplicate it.
					if (message.replaying) return;
					const rootSessionId = conv.driverSessionId;
					if (!rootSessionId) return;
					const text = subagentContentText(message.content);
					if (message.senderSessionId === rootSessionId && message.recipientSessionId) {
						rootSubagentCards.get(message.recipientSessionId)?.setPrompt(text);
					} else if (message.recipientSessionId === rootSessionId && message.senderSessionId) {
						rootSubagentCards.get(message.senderSessionId)?.reply(text);
					}
				},
				onSubagentClosed: (reason) => {
					// The connection is gone while some children were still live: settle their
					// cards and say why the result is unknown. A normal turn end never fires this.
					const why =
						reason === "connection-lost"
							? pick(this.lang, "与引擎的连接中断，子代理结果未知", "Engine connection lost; subagent result unknown")
							: reason === "abort" || reason === "dispose"
								? pick(
										this.lang,
										"父回合已中止或会话关闭，子代理结果未知",
										"Parent turn aborted or conversation closed; subagent result unknown",
									)
								: undefined;
					runDeferredAcpSettles(this.acpHost(), conv.id, why);
					markAcpSubagentDescendantsUnknown(this.acpHost(), conv.id, why);
				},
				// Engine permission request (Claude Code `can_use_tool`) -> reuse the same
				// tool_approval_* messages the pi engine already drives the approval dialog with.
				// NOTE: no flushSnapshot() right after this frame — the dialog is immediate.
				// A later full snapshot restores it from `state.pendingApprovals` anyway.
				// An engine prompt has no durable rule store behind it, so the answer is always
				// one-shot: "always allow for this conversation" would be a lie (scopeless).
				supportsApproval: true,
				onAskUserQuestions: (questions, signal) => this.askUserForConversation(conv.id).askUser(questions, signal),
				onApprovalRequest: (requestId, toolName, params, options) => {
					const subagentTitle = options?.subagentTitle?.trim();
					this.requestApproval(requestId, toolName, params, driver, {
						idPrefix: `ua-${conv.id}-`,
						suggestions: options?.suggestions,
						conversationId: conv.id,
						...(subagentTitle
							? {
									reason: `子代理请求执行（${subagentTitle}）`,
									reasonEn: `Subagent request (${subagentTitle})`,
									conversationTitle: subagentTitle,
								}
							: {}),
					});
				},
			};

			let internalMcpToken: string | null = null;
			let releaseInternalTools: (() => void) | null = null;
			try {
				// Must return: async sink methods (onApprovalRequest wiring, future ones) rely on
				// the value/promise; the original form swallowed it, so callers waited forever.
				const guardedSink = this.guardSink(sink, isCurrent, isReachable);
				driver.setSystemPromptAppendix?.(this.markerSvc.buildGuidance().trim());
				const mcpUrl = this.internalMcpUrl?.();
				const bridgeConfig = resolveToolBridgeConfig(this.stateStore?.getSettingsSnapshot(this.clientId), this.engine);
				// 宿主工具进引擎只有一条判据（能不能进程内收），两条运输方式，同一份 `buildInternalMcpTools()`：
				// 进程内 ToolSource 优先，否则才走内部 MCP 端点。`capabilities` 未声明（旧驱动 / 测试 mock）= 没有进程内通道。
				if (driver.capabilities?.inProcessTools) {
					if (bridgeConfig.enabled) {
						driver.setInternalTools?.(this.buildInternalMcpTools(conv.id));
						releaseInternalTools = () => driver.setInternalTools?.(null);
					} else {
						driver.setInternalTools?.(null);
					}
				} else if (bridgeConfig.enabled && mcpUrl && driver.capabilities.mcpTransport === "http") {
					internalMcpToken = internalMcpRegistry.register({
						clientId: this.clientId,
						conversationId: conv.id,
						cwd: turn.cwd,
						listTools: () => this.buildInternalMcpTools(conv.id),
						signal: turn.abortController.signal,
					});
					driver.setInternalMcp?.({ url: mcpUrl, token: internalMcpToken });
				} else {
					driver.setInternalMcp?.(null);
				}
				const parallelOn = this.stateStore?.getSettings(this.clientId)?.parallelReminderEnabled !== false;
				const peers = parallelOn ? (this.parallelPeersProvider?.()?.(turn.cwd, conv.id, this.clientId) ?? []) : [];
				if (parallelOn && peers.length > 0) {
					const shown = peers
						.map((o) =>
							o.sameClient
								? o.isSubagent
									? `本窗口子代理「${o.title}」`
									: `本窗口「${o.title}」`
								: `另一处「${o.title}」`,
						)
						.slice(0, 3)
						.join("、");
					const more = peers.length > 3 ? `等 ${peers.length} 处` : "";
					this.emitNotice(
						"info",
						`同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
						`Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
					);
				}
				// 事实的**位置与去重**口径与内核同源（`contracts/turn-context.ts`）：这里只产原话，
				// 由 `turnContextNoteFor` 记账——同一份事实拼过一次之后不再每轮重复（历史里会堆过期简报，
				// 也白烧 token）。ACP 没有「追加隐藏旁注」的物理形态，正文就是它唯一的落点。
				const claimBriefing = this.turnContextNoteFor(
					conv.id,
					claimBriefingText({
						cwd: turn.cwd,
						self: { convId: conv.id, title: conv.title },
						claims: refreshClaimsForTurn(this.claimStore?.(), turn.cwd, conv.id),
						peers,
						touches: () => extractTouches(conv.messages as never),
					}),
				);
				const basePrompt = effectiveRebuiltContext ? `${effectiveRebuiltContext}\n\n${finalPrompt}` : finalPrompt;
				await driver.sendPrompt(
					claimBriefing ? `${basePrompt}\n\n${claimBriefing.text}` : basePrompt,
					effectiveAttachments,
					guardedSink,
				);
				// 送到了才算说过（`sendPrompt` 抛错时这一份事实模型根本没看到，下一轮还要再说）。
				this.commitTurnContext(conv.id, claimBriefing);
			} catch (err: unknown) {
				if (!isCurrent()) return;
				const msg = err instanceof Error ? err.message : String(err);
				this.emitNotice("error", `驱动执行异常: ${msg}`, `Driver execution error: ${msg}`);
				this.finalizeTurn(turn);
			} finally {
				if (internalMcpToken) {
					internalMcpRegistry.unregister(internalMcpToken);
					const active = this.activeTurns.get(conv.id);
					if (!this.disposed && (!active || active === turn)) {
						driver.setInternalMcp?.(null);
					}
				}
				if (releaseInternalTools) {
					const active = this.activeTurns.get(conv.id);
					if (!this.disposed && (!active || active === turn)) releaseInternalTools();
				}
			}
		} catch (err) {
			if (!isCurrent()) return;
			this.finalizeTurn(turn);
			this.emitNotice("error", String(err), String(err));
		}
	}

	/**
	 * Inject a follow-up into the running turn. Returns `false` when the engine
	 * cannot take it (no channel / settled turn / transport error), in which case
	 * the caller keeps the legacy abort+resend fallback.
	 */
	private async steerActiveTurn(
		turn: ActiveUniversalTurn,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<boolean> {
		const conv = turn.conv;
		turn.steeringInFlight = true;
		try {
			let finalPrompt: string;
			let effectiveAttachments: ReturnType<typeof materializeUploads>;
			try {
				const availableSkills = await this.collectUniversalSkills(turn.cwd);
				if (this.activeTurns.get(conv.id) !== turn) return false;
				// 技能扫描期间如果刚启动了工具，抢占式注入不能再发，否则会掐断该工具。
				if (turn.driver.steerPreempts && turn.pendingToolCalls > 0) return false;
				const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
				effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
					clientId: this.clientId,
					dataDir: this.dataDir,
					maxInlineImageBytes: turn.driver.maxInlineImageBytes,
				});
				finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);
			} catch {
				return false;
			}
			let outcome: SteerOutcome;
			try {
				outcome = await turn.driver.steer(finalPrompt, effectiveAttachments);
			} catch {
				return false;
			}
			if (outcome !== "injected") {
				// `unsupported` 已由驱动自己落到能力位上（`getEngineCapabilities().steer === false`），
				// 这里只需让界面立刻知道，不再维护第二份状态。
				if (outcome === "unsupported") this.flushSnapshot();
				return false;
			}
			// 注入是异步的（含 30s RPC 超时）：回来时这一轮可能已经收口。此时**内容不能丢**
			// （引擎已经收下了），但也不能再给它开一条新的流式消息——那会留下一个永远等不到
			// 后续的空消息。判定只影响「要不要开新段」，不影响「要不要落账」。
			const turnStillLive = this.activeTurns.get(conv.id) === turn;

			// Split the assistant stretch at the injection point so the user message
			// lands between what the model said before and after the steer, then start
			// a fresh streaming message for the continuation.
			this.flushAssistantStretch(turn);
			const now = Date.now();
			conv.messages.push({
				id: `u-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text }],
				timestamp: now,
			});
			if (effectiveAttachments.length > 0) {
				for (const card of createAttachmentUiMessages(effectiveAttachments, now)) conv.messages.push(card);
			}
			conv.updatedAt = now;
			if (!conv.isEphemeral) void this.store.saveConversation(turn.cwd, conv).catch(() => undefined);
			this.sessionDrafts.delete(conv.id);
			this.emitConversations();
			if (turnStillLive) {
				turn.streamingMessage = {
					id: `a-${now}-${randomUUID().slice(0, 6)}`,
					role: "assistant",
					content: [],
					timestamp: now,
					model: this.currentModel,
				};
			}
			this.flushSnapshot();
			return true;
		} finally {
			turn.steeringInFlight = false;
		}
	}

	/**
	 * ACP `compaction_update` → the existing compaction banner / summary card.
	 * The terminal frame carries the complete summary; a chunk-only engine still
	 * gets its text from `handleCompactionSummaryChunk`.
	 */
	private handleCompactionUpdate(turn: ActiveUniversalTurn, update: AgentCompactionUpdate): void {
		if (!update.compactionId) return;
		const status = update.status;
		if (status === "in_progress") {
			this.startCompaction(turn, update.compactionId, update.summary);
			return;
		}
		if (status === "completed" || status === "failed" || status === "cancelled") {
			this.finishCompaction(turn, update.compactionId, status, update.summary, update.error);
		}
	}

	private handleCompactionSummaryChunk(turn: ActiveUniversalTurn, chunk: AgentCompactionSummaryChunk): void {
		if (!chunk.compactionId || !chunk.text) return;
		// ACP: the first frame seen for an id creates the compaction, so a chunk may
		// arrive before the in_progress update. Treat it as the start.
		if (turn.compaction?.id !== chunk.compactionId) this.startCompaction(turn, chunk.compactionId);
		const state = turn.compaction;
		if (state?.id === chunk.compactionId) state.summary += chunk.text;
	}

	private startCompaction(turn: ActiveUniversalTurn, compactionId: string, summary?: string): void {
		if (this.activeTurns.get(turn.conv.id) !== turn) return;
		if (turn.compaction?.id === compactionId) {
			if (summary) turn.compaction.summary = summary;
			return;
		}
		const stats = this.ensureStats(turn.conv);
		const tokens = stats.contextUsage.tokens;
		const percent = stats.contextUsage.percent;
		const reason = turn.manualCompact ? "manual" : percent !== null && percent >= 100 ? "overflow" : "threshold";
		const compaction: ActiveCompaction = {
			id: compactionId,
			reason,
			startedAt: Date.now(),
			summary: summary ?? "",
			...(typeof tokens === "number" && Number.isFinite(tokens) ? { tokensBefore: tokens } : {}),
		};
		turn.compaction = compaction;
		this.flushSnapshot();
	}

	private finishCompaction(
		turn: ActiveUniversalTurn,
		compactionId: string,
		status: "completed" | "failed" | "cancelled",
		summary?: string,
		error?: string,
	): void {
		const live = this.activeTurns.get(turn.conv.id) === turn;
		const state = turn.compaction?.id === compactionId ? turn.compaction : undefined;
		const text = (summary ?? "").trim() || state?.summary.trim() || "";
		const tokensBefore = state?.tokensBefore;
		if (turn.compaction?.id === compactionId) turn.compaction = undefined;

		if (status === "failed") {
			const detail = (error ?? "").trim();
			this.emitNotice(
				"error",
				`压缩失败${detail ? `：${detail}` : ""}`,
				`Compaction failed${detail ? `: ${detail}` : ""}`,
			);
			this.flushSnapshot();
			return;
		}
		if (status === "cancelled") {
			this.emitNotice("info", "压缩已取消", "Compaction cancelled");
			this.flushSnapshot();
			return;
		}
		if (!text) {
			this.flushSnapshot();
			return;
		}

		const cardId = `c-${compactionId}`;
		if (turn.conv.messages.some((m) => m.id === cardId)) {
			// The SDK can duplicate terminal compact_result frames; the first one
			// already inserted the card (and split the stretch).
			this.flushSnapshot();
			return;
		}
		const card: UiMessage = {
			id: cardId,
			role: "compactionSummary",
			content: [{ type: "text", text }],
			timestamp: Date.now(),
			...(tokensBefore !== undefined ? { tokensBefore } : {}),
			// Claude's folded history lives in the CLI/transcript, not in a card-local
			// `compactedMessages` list: the "view compacted history" action would 404.
			historyAvailable: false,
		};
		// Put the card where the compaction finished: flush what came before, insert
		// the card, then open a fresh assistant stretch for what follows.
		if (live) this.flushAssistantStretch(turn);
		turn.conv.messages.push(card);
		if (live) {
			const now = Date.now();
			turn.streamingMessage = {
				id: `a-${now}-${randomUUID().slice(0, 6)}`,
				role: "assistant",
				content: [],
				timestamp: now,
				model: this.currentModel,
			};
		}
		if (!turn.conv.isEphemeral) this.store.queueWrite(turn.cwd, turn.conv);
		this.flushSnapshot();
	}

	/**
	 * Move the in-progress assistant message (and any settled tool results) into
	 * the transcript and reset the per-stretch accumulators. Used both at turn end
	 * and when a steering message splits the turn.
	 */
	private flushAssistantStretch(turn: ActiveUniversalTurn): void {
		if (turn.streamingText) turn.markerText += turn.streamingText;
		if (turn.streamingMessage) {
			if (turn.streamingText.includes("[[")) {
				for (const block of turn.streamingMessage.content) {
					if (block.type === "text") {
						(block as UiTextBlock).text = stripMarkers((block as UiTextBlock).text);
					}
				}
			}
			// 落盘前清掉纯空白 thinking 块，避免对话结束后多出空思考胶囊
			turn.streamingMessage.content = turn.streamingMessage.content.filter(
				(block) => !(block.type === "thinking" && !(typeof block.thinking === "string" && block.thinking.trim())),
			);
			// 首 token 之前就插队时这一段是空的：推进转录只会在对话里留一个空气泡。
			if (turn.streamingMessage.content.length > 0) {
				turn.stretchStartId ??= turn.streamingMessage.id;
				turn.conv.messages.push(turn.streamingMessage);
			}
			turn.streamingMessage = null;
		}
		if (turn.pendingToolResults.length > 0) {
			turn.conv.messages.push(...turn.pendingToolResults);
			turn.pendingToolResults = [];
		}
		turn.streamingThinking = "";
		turn.streamingText = "";
		turn.streamingBlockRaw = "";
	}

	/**
	 * 把本回合的失败写成一条 assistant 错误气泡（形状与分类在 `makeTurnErrorMessage`）。
	 *
	 * 不往已吐过内容的 `streamingMessage` 上贴：`stopReason: "error"` 会让 `dangling-tools`
	 * 整条忽略那条消息里的 toolCall，它们就变成永远补不上的孤儿。推之前先 flush 本段，
	 * 保证错误气泡排在本回合已吐内容与工具结果之后。
	 */
	private attachTurnError(turn: ActiveUniversalTurn, errText: string): void {
		if (this.activeTurns.get(turn.conv.id) !== turn) return;
		this.flushAssistantStretch(turn);
		const now = Date.now();
		turn.conv.messages.push(
			makeTurnErrorMessage({
				id: `a-${now}-${randomUUID().slice(0, 6)}`,
				errText,
				now,
				model: this.currentModel,
				...(turn.modelRetries ? { retries: turn.modelRetries } : {}),
			}),
		);
	}

	private emitDelta(turn: ActiveUniversalTurn, assistantMessageEvent: { type: string; delta?: string }): void {
		if (!turn.streamingMessage) return;
		const seq = (this.deltaSeqByConversation.get(turn.conv.id) ?? 0) + 1;
		this.deltaSeqByConversation.set(turn.conv.id, seq);
		this.send({
			type: "message_delta",
			conversationId: turn.conv.id,
			seq,
			messageId: turn.streamingMessage.id,
			usage: null,
			assistantMessageEvent,
		});
	}

	private checkpointTurn(turn: ActiveUniversalTurn): void {
		if (this.disposed || turn.conv.isEphemeral) return;
		if (this.activeTurns.get(turn.conv.id) !== turn) return;
		if (turn.checkpointTimer) {
			clearTimeout(turn.checkpointTimer);
			turn.checkpointTimer = null;
		}
		const extra: UiMessage[] = [];
		if (turn.streamingMessage && turn.streamingMessage.content.length > 0) {
			const cleaned = turn.streamingMessage.content.filter(
				(block) => !(block.type === "thinking" && !(typeof block.thinking === "string" && block.thinking.trim())),
			);
			if (cleaned.length > 0) {
				const hasMarker = turn.streamingText.includes("[[");
				extra.push({
					...turn.streamingMessage,
					content: hasMarker
						? cleaned.map((b) =>
								b.type === "text" && typeof b.text === "string" ? { ...b, text: stripMarkers(b.text) } : b,
							)
						: cleaned,
				});
			}
		}
		if (turn.pendingToolResults.length > 0) {
			extra.push(...turn.pendingToolResults);
		}
		if (extra.length === 0) return;
		this.store.queueWrite(turn.cwd, {
			...turn.conv,
			messages: [...turn.conv.messages, ...extra],
			updatedAt: Date.now(),
		});
	}

	private scheduleTurnCheckpoint(turn: ActiveUniversalTurn): void {
		if (this.disposed || turn.conv.isEphemeral || turn.checkpointTimer) return;
		turn.checkpointTimer = setTimeout(() => {
			turn.checkpointTimer = null;
			this.checkpointTurn(turn);
		}, 2000);
		turn.checkpointTimer.unref?.();
	}

	private finalizeTurn(turn: ActiveUniversalTurn, meta?: AgentTurnMeta): void {
		if (this.activeTurns.get(turn.conv.id) !== turn) return;
		if (turn.checkpointTimer) {
			clearTimeout(turn.checkpointTimer);
			turn.checkpointTimer = null;
		}
		this.askWaiter.cancelConversation(turn.conv.id, "Turn ended");
		turn.turnTimer.end();
		turn.turnTimer.clear();
		this.onRunEvent?.({
			type: "run_end",
			conversationId: turn.conv.id,
			clientId: this.clientId,
			sessionId: turn.conv.driverSessionId,
			runId: turn.runId,
			at: Date.now(),
		});
		this.activeTurns.delete(turn.conv.id);
		// 在 settle 之前数：settle 会把仍 streaming 的原生子行标成 unknown。
		noteAcpSubagentTurnEnd(this.acpHost(), turn.conv.id);
		// The ACP connection stays open after this turn. If native children are still live,
		// the turn ended for the user but not for them: keep their rows/cards live and settle
		// them only when they finish (or when a forced close arrives).
		// 原生子代理的活性只有一个来源（驱动 → 槽），回合收尾、孤儿收口、保活结算都用这一份，
		// 不再另外走会话表再算一遍「谁还在跑」。
		const liveNativeChildren = turn.driver.liveSubagentSessionIds?.() ?? [];
		// 还有活子代理就把结算推迟，否则当场结算（规则本体在 `acp-subagent-runtime.ts`）。
		settleAcpSubagentsAtTurnEnd(this.acpHost(), turn.conv.id, liveNativeChildren, turn.settleSubagents);
		// A terminal frame that never arrived must not leave a banner (or a compaction
		// gate) behind; the turn is over either way.
		turn.compaction = undefined;
		if (this.activeTurns.size === 0 && this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
			this.snapshotTimer = null;
		}

		const conv = turn.conv;
		this.flushAssistantStretch(turn);
		// 从**本回合第一段** assistant 消息往后扫（只收本回合，不重扫历史）。
		// 插队会把回合切成多段，用最后一段当起点会漏掉前面几段里的孤儿调用（#1113 的老形态）。
		// 仍在跑的原生子代理卡不算孤儿：连接还会给它结果，不能提前写 `interrupted`。
		closeOrphanToolCalls(conv, turn.stretchStartId, new Set(liveNativeChildren.map(acpSubagentCardId)));

		const stats = this.ensureStats(conv);

		if (meta?.usage) {
			const u = meta.usage;
			stats.tokens.input += u.inputTokens ?? 0;
			stats.tokens.output += u.outputTokens ?? 0;
			stats.tokens.cacheRead += u.cacheReadTokens ?? 0;
			stats.tokens.cacheWrite += u.cacheWriteTokens ?? 0;
			stats.tokens.total = stats.tokens.input + stats.tokens.output;

			stats.cost += this.settleTurnCost(conv, turn.driver, meta);
			const reportedWin = meta.contextWindow ?? u.contextWindow;
			const promptTokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
			const turnOutput = u.outputTokens ?? 0;
			const totalCtx = meta.contextTokens ?? u.contextTokens ?? (promptTokens > 0 ? promptTokens + turnOutput : null);
			// 回合结束以最终值为准：回合中途的 `onUsageUpdate` 先上屏，这里覆盖一次。
			this.applyContextUsage(conv, totalCtx, reportedWin);
		}

		if (typeof (turn.driver as any).getActiveSessionId === "function") {
			const activeSid = (turn.driver as any).getActiveSessionId();
			if (activeSid && conv.driverSessionId !== activeSid) {
				conv.driverSessionId = activeSid;
			}
		}
		if (turn.driver.consumeSlashCommandsChanged?.()) void this.pushSlashCommands();

		finishTurnTiming(conv);
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) {
			this.store.queueWrite(turn.cwd, conv);
		}
		const finalText = turn.markerText;
		if (finalText && finalText.includes("[[")) {
			this.markerOrigins.set(conv.id, { conv, cwd: turn.cwd });
			void this.markerSvc.handleAssistantText(conv.id, finalText);
		}
		this.flushSnapshot();
		void this.refreshSessions();

		const next =
			turn.steeringQueue.length > 0
				? turn.steeringQueue.shift()!
				: turn.followUpQueue.length > 0
					? turn.followUpQueue.shift()!
					: undefined;
		if (!this.disposed && next) {
			this.flushSnapshot();
			void this.prompt(next.text, next.payloadAttachments ?? next.attachments, undefined, conv, "", next.clientId);
		}
	}

	/** UI setting: Claude Code permission mode (env stays the fallback). */
	async setClaudePermissionMode(mode: string): Promise<void> {
		const options = this.driver.permissionModeOptions?.() ?? [];
		if (options.length === 0) return;
		if (!options.includes(mode)) {
			this.emitNotice(
				"warning",
				`未知权限模式「${mode}」，默认未改`,
				`Unknown permission mode "${mode}"; setting unchanged`,
			);
			return;
		}
		this.driver.setPermissionMode?.(mode);
		await this.stateStore?.saveSettings?.(this.clientId, { claudePermissionMode: mode });
		this.pushClaudePermission();
	}

	private pushClaudePermission(): void {
		const options = this.driver.permissionModeOptions?.();
		if (!options || options.length === 0) return;
		this.send({ type: "claude_permission", modes: options, current: this.driver.currentPermissionMode?.() ?? "" });
	}

	/** Approval reply routed here from dispatch (`tool_approval_response`). */
	/**
	 * Wrap a sink so late callbacks from a superseded turn are dropped.
	 *
	 * Root-stream callbacks are turn-scoped. Native-subagent and approval callbacks are
	 * **connection-scoped**: they must keep flowing after `finalizeTurn` removed the turn,
	 * while the ACP connection still owns the conversation (background children). Only the
	 * conversation being gone (or the host disposed) ends their reachability.
	 *
	 * Only *functions* are wrapped: plain data such as `supportsApproval` must pass through
	 * unchanged, otherwise `sink.supportsApproval === true` reads as a function and the
	 * driver concludes there is no approval channel. The wrapper also has to return the
	 * call's value, or async sink methods never resolve.
	 */
	private guardSink(sink: AgentEventSink, isCurrent: () => boolean, isReachable: () => boolean): AgentEventSink {
		const reachableKeys = new Set<keyof AgentEventSink>([
			"onSubagentSpawned",
			"onSubagentMessage",
			"onSubagentReset",
			"onSubagentClosed",
			"onApprovalRequest",
			"onAskUserQuestions",
		]);
		return new Proxy(sink, {
			get: (target, key: keyof AgentEventSink) => {
				const value = target[key];
				if (typeof value !== "function") return value;
				const allowed = reachableKeys.has(key) ? isReachable : isCurrent;
				return (...args: unknown[]) => {
					if (!allowed()) return undefined;
					return (value as (...args: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}

	/**
	 * Ask the UI to approve one engine tool call. Shared by the session driver and its
	 * subagents: subagent prompts are surfaced in the parent conversation so a human can
	 * answer them, and they keep the same safety rails (deny when nobody is attached,
	 * watchdog for unattended clients).
	 */
	private requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
		},
	): void {
		const id = `${opts?.idPrefix ?? ""}${requestId}`;
		const convId = opts?.conversationId;
		const frame: Extract<ServerMessage, { type: "tool_approval_pending" }> = {
			type: "tool_approval_pending",
			id,
			toolCallId: `tc-${requestId}`,
			toolName,
			params,
			reason: opts?.reason ?? "",
			reasonEn: opts?.reasonEn ?? "",
			scopeless: true,
			argsEditable: driver.supportsApprovalEdit === true,
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
			...(convId ? { conversationId: convId } : {}),
			...(opts?.suggestions ? { suggestions: opts.suggestions } : {}),
		};
		if (this.sinks.size === 0 && !this.canWaitForDetachedClient()) {
			void driver.respondApproval(requestId, "deny", undefined, "no attached client");
			this.emitNotice(
				"warning",
				`无人可答的审批（该会话没有已连接的界面）：已拒绝工具 ${toolName}。`,
				`Approval nobody can answer (no attached client): tool ${toolName} was denied.`,
			);
			return;
		}
		this.pendingApprovals.set(id, {
			requestId,
			toolName,
			driver,
			conversationId: opts?.conversationId,
			frame,
		});
		const timeoutMs = unattendedApprovalTimeoutMs(this.clientId);
		if (timeoutMs !== null) {
			const timer = setTimeout(() => {
				this.approvalTimers.delete(id);
				const entry = this.pendingApprovals.get(id);
				if (!entry) return;
				this.pendingApprovals.delete(id);
				void (entry.driver ?? driver).respondApproval(entry.requestId, "deny", undefined, "unattended timeout");
				this.send({ type: "tool_approval_resolved", id });
				this.emitNotice(
					"warning",
					`无人值守审批超时（${Math.round(timeoutMs / 1000)}s）：已拒绝工具 ${toolName}。`,
					`Unattended approval timed out after ${Math.round(timeoutMs / 1000)}s: tool ${toolName} was denied.`,
				);
			}, timeoutMs);
			timer.unref?.();
			this.approvalTimers.set(id, timer);
		}
		this.send(frame);
	}

	resolveToolApproval(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
		_scope?: unknown,
	): boolean {
		const entry = this.pendingApprovals.get(id);
		if (!entry) return false;
		this.pendingApprovals.delete(id);
		this.clearApprovalTimer(id);
		// A subagent prompt must be answered on the subagent own driver (its own CLI process).
		void (entry.driver ?? this.driver).respondApproval(entry.requestId, decision, editedParams, reason);
		this.send({ type: "tool_approval_resolved", id });
		return true;
	}

	private clearApprovalTimer(id: string): void {
		const timer = this.approvalTimers.get(id);
		if (!timer) return;
		clearTimeout(timer);
		this.approvalTimers.delete(id);
	}

	/** Deny every outstanding approval (turn aborted/ended) so the engine never hangs. */
	private denyPendingApprovals(reason: string, conversationId?: string): void {
		if (this.pendingApprovals.size === 0) return;
		for (const [id, entry] of this.pendingApprovals) {
			if (conversationId && entry.conversationId !== conversationId) continue;
			this.clearApprovalTimer(id);
			void (entry.driver ?? this.driver).respondApproval(entry.requestId, "deny", undefined, reason);
			this.send({ type: "tool_approval_resolved", id });
			this.pendingApprovals.delete(id);
		}
	}

	private async abortConversation(conversationId: string): Promise<void> {
		const existing = this.conversationAborts.get(conversationId);
		if (existing) return existing;
		const turn = this.activeTurns.get(conversationId);
		if (!turn) return;
		this.denyPendingApprovals("aborted", conversationId);
		turn.abortController.abort();
		this.askWaiter.cancelConversation(conversationId, "Generation stopped");
		const aborting = Promise.resolve().then(async () => {
			turn.steeringQueue.length = 0;
			turn.followUpQueue.length = 0;
			this.finalizeTurn(turn);
			await turn.driver.abort();
			this.emitNotice("info", "已停止生成", "Generation stopped");
		});
		this.conversationAborts.set(conversationId, aborting);
		try {
			await aborting;
		} finally {
			if (this.conversationAborts.get(conversationId) === aborting) {
				this.conversationAborts.delete(conversationId);
			}
		}
	}

	async abort(): Promise<void> {
		await this.abortConversation(this.activeConvId);
	}

	async abortBash(conversationId?: string): Promise<void> {
		await this.abortConversation(conversationId ?? this.activeConvId);
	}

	/** 规则与文案在 `transcript-edits.ts`；本类只给端口（改写后的收尾走 `settleTranscript`）。 */
	async deleteMessage(messageId: string, conversationId?: string): Promise<void> {
		await deleteUniversalMessage(this.transcriptEditHost(), messageId, conversationId);
	}

	/** 改写转录后的统一收尾：落盘 → 通知前端 → 刷新历史。 */
	private async settleTranscript(conv: UniversalConversation, resetDriver: boolean): Promise<void> {
		if (resetDriver) {
			conv.driverSessionId = undefined;
			conv.pendingContextRebuild = conv.messages.length > 0;
		}
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) await this.store.saveConversation(conv.cwd ?? this.cwd, conv);
		this.emitConversations();
		this.flushSnapshot();
		void this.refreshSessions();
	}

	private transcriptEditHost(): TranscriptEditHost {
		return {
			activeConversation: () => this.activeConv,
			findConversation: (id) => this.resolveConversationAcrossProjects(id).conv,
			hasActiveTurn: (id) => this.activeTurns.has(id),
			abortConversation: (id) => this.abortConversation(id),
			notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushSnapshot: () => this.flushSnapshot(),
			settleTranscript: (conv, resetDriver) => this.settleTranscript(conv, resetDriver),
		};
	}

	async retryLast(): Promise<void> {
		const conv = this.activeConv;
		if (this.activeTurns.has(conv.id)) {
			await this.abortConversation(conv.id);
		}
		for (let i = conv.messages.length - 1; i >= 0; i--) {
			const m = conv.messages[i];
			if (m.role !== "user") continue;
			const retryText = messageTextWithQuotes(m).trim();
			if (!retryText) continue;
			let cutIdx = i;
			while (
				cutIdx > 0 &&
				conv.messages[cutIdx - 1]?.role === "custom" &&
				(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
			) {
				cutIdx--;
			}
			conv.messages.splice(cutIdx);
			conv.driverSessionId = undefined;
			conv.pendingContextRebuild = false;
			const context = buildRebuiltContext(conv.messages);
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(conv.cwd ?? this.cwd, conv);
			}
			this.emitConversations();
			this.flushSnapshot();
			void this.refreshSessions();
			await this.prompt(retryText, undefined, undefined, conv, context);
			return;
		}
	}

	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): void {
		const turn = this.activeTurns.get(this.activeConvId);
		const queue = kind === "steer" ? turn?.steeringQueue : turn?.followUpQueue;
		if (!queue) return;
		const next = removeQueuedEntry(queue, { id, text, index });
		if (next.length !== queue.length) {
			queue.splice(0, queue.length, ...next);
			this.flushSnapshot();
		}
	}

	async newChat(_preset?: string, ephemeral = false, onReady?: (id: string) => void): Promise<boolean | void> {
		const newConv = this.createEmptyConversation("新对话", Boolean(ephemeral));
		this.conversations.set(newConv.id, newConv);
		this.activeConvId = newConv.id;
		if (!newConv.isEphemeral) {
			await this.store.saveConversation(this.cwd, newConv);
		}
		this.emitConversations();
		this.flushSnapshot();
		void this.refreshSessions();
		onReady?.(newConv.id);
		return true;
	}

	async readQuickAskConversation(
		source: import("../quick-ask-context.js").QuickAskConversationSource,
		signal: AbortSignal,
	): Promise<import("../quick-ask-context.js").QuickAskConversationSnapshot | undefined> {
		signal.throwIfAborted();
		const id = source.conversationId ?? source.sessionFile;
		if (
			!id ||
			!/^[a-zA-Z0-9_-]+$/.test(id) ||
			(source.conversationId && source.sessionFile && source.conversationId !== source.sessionFile)
		)
			return undefined;
		const { conv, cwd: resolvedCwd } = this.resolveConversationAcrossProjects(id);
		return conv
			? captureQuickAskConversation(conv.title, conv.id, conv.messages, conv.cwd ?? resolvedCwd ?? this.cwd)
			: undefined;
	}

	private resolveConversationAcrossProjects(id: string): { conv?: UniversalConversation; cwd?: string } {
		const inMem = this.conversations.get(id);
		if (inMem) return { conv: inMem, cwd: inMem.cwd ?? this.cwd };
		const inCurrent = this.store.loadConversation(this.cwd, id);
		if (inCurrent) return { conv: inCurrent, cwd: this.cwd };
		const knownCwd = this.sessionCwdById.get(id);
		if (knownCwd && normalizePathKey(knownCwd) !== normalizePathKey(this.cwd)) {
			const inKnown = this.store.loadConversation(knownCwd, id);
			if (inKnown) return { conv: inKnown, cwd: knownCwd };
		}
		const found = this.store.findConversationById(id);
		if (found) return { conv: found.conv, cwd: found.cwd ?? knownCwd };
		return {};
	}

	async switchConversation(id: string, notifyTransition = true): Promise<void> {
		assertEngineWorkspaceSupported(this.sandboxes, this.cwd, this.engine);
		let { conv, cwd: targetCwd } = this.resolveConversationAcrossProjects(id);
		if (conv && targetCwd && normalizePathKey(targetCwd) !== normalizePathKey(this.cwd)) {
			await this.setCwd(targetCwd);
			conv = this.conversations.get(id) ?? conv;
		}
		if (conv) {
			this.activateConversation(conv);
		} else {
			this.emitNotice(
				"warning",
				"未能找到目标会话，已保持在当前对话",
				"Target conversation not found, staying on current conversation",
			);
			if (notifyTransition) {
				this.send({
					type: "transition_progress",
					kind: "conversation",
					target: id,
					phase: "error",
					progress: 100,
					text: "未能找到目标会话",
					textEn: "Target conversation not found",
				});
			}
		}
		this.emitConversations();
		this.flushSnapshot();
		void this.refreshSessions();
	}

	async switchSession(path: string, sessionId?: string): Promise<void> {
		const targetId = sessionId || path;
		if (targetId) {
			await this.switchConversation(targetId, false);
		} else {
			this.flushSnapshot();
		}
		this.send({
			type: "transition_progress",
			kind: "session",
			target: path,
			phase: "done",
			progress: 100,
			text: "会话加载完成",
			textEn: "Session loaded",
		});
	}

	async setPlanMode(enabled: boolean, conversationId?: string): Promise<void> {
		const conv = this.conversations.get(conversationId ?? this.activeConvId);
		if (!conv || conv.planMode === enabled) return;
		conv.planMode = enabled;
		conv.updatedAt = Date.now();
		this.conversationDriver(conv).setPlanMode?.(enabled);
		const notice = planModeNoticeText(enabled);
		this.emitNotice("info", notice.text, notice.textEn);
		if (!conv.isEphemeral) void this.store.saveConversation(conv.cwd ?? this.cwd, conv).catch(() => undefined);
		this.flushSnapshot();
	}

	/** 派活路由本体在 `server/universal/delegate-dispatch.ts`（分支可直测）；这里只接宿主能力。 */
	private maybeDispatchToDelegate(conv: UniversalConversation, text: string): boolean {
		if (conv.delegateMode !== true) return false;
		return dispatchToDelegate(
			{
				getConversation: (id) =>
					this.conversations.get(id) ?? this.store.loadConversation(conv.cwd ?? this.cwd, id) ?? undefined,
				createExecutor: (parent, title) => {
					const exec = this.createEmptyConversation(title, false);
					exec.cwd = parent.cwd ?? this.cwd;
					this.conversations.set(exec.id, exec);
					void this.store.saveConversation(exec.cwd, exec).catch(() => undefined);
					this.emitConversations();
					return exec;
				},
				setDelegateConvId: (parentId, execId) => {
					const parent = this.conversations.get(parentId);
					if (!parent) return;
					parent.delegateConvId = execId ?? undefined;
					void this.store.saveConversation(parent.cwd ?? this.cwd, parent).catch(() => undefined);
				},
				sendTo: (executor, trimmed) => {
					void this.prompt(trimmed, undefined, false, executor)
						.then(() => {
							const notice = delegateCompletionNotice(executor);
							if (notice) this.emitNotice("info", notice.text, notice.textEn);
							this.flushSnapshot();
						})
						.catch(() => undefined);
				},
				notice: (level, text, textEn) => this.emitNotice(level, text, textEn),
				lang: () => this.lang,
				flush: () => this.flushSnapshot(),
			},
			conv,
			text,
		);
	}

	/**
	 * 跨引擎交接：把当前对话的**任务状态**（不是逐条历史）交给另一个引擎，新建一条目标对话。
	 * 源对话保持不动；目标对话带 `handoffFrom`，首轮上下文由 `pendingContextRebuild` 注入简报。
	 *
	 * `detailed = true` 时先让模型生成摘要（一次额外调用）；没有摘要器就**失败**，不静默降级。
	 */
	async handoffConversation(
		conversationId: string,
		targetEngine: string,
		options: { readonly detailed?: boolean } = {},
	): Promise<string | null> {
		const source = this.conversations.get(conversationId) ?? this.store.loadConversation(this.cwd, conversationId);
		if (!source) return null;
		if (source.engine === targetEngine) {
			this.emitNotice("warning", "目标引擎与当前对话相同，无需交接", "Target engine is the same; nothing to hand off");
			return null;
		}

		let summary: string | undefined;
		if (options.detailed) {
			// 「先生成简报」= 先让源引擎压缩当前对话（一次真实的模型调用），再把压缩摘要带进简报。
			// 不支持手动压缩的引擎明确失败，不假装生成了摘要。
			const canCompact = Boolean(this.conversationDriver(source).handlesNativeSlashCommand?.("compact"));
			if (!canCompact) {
				this.emitNotice(
					"error",
					`${this.driver.name} 引擎不支持手动压缩，无法「先生成简报」；请改用直接交接`,
					`${this.driver.name} does not support manual compaction, so a briefing cannot be generated; use direct handoff`,
				);
				return null;
			}
			try {
				await this.prompt("/compact", undefined, false, source);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.emitNotice("error", `生成交接简报失败：${message}`, `Handoff briefing failed: ${message}`);
				return null;
			}
			const card = [...source.messages].reverse().find((message) => message.role === "compactionSummary");
			summary = card ? messageText(card) : undefined;
		}
		const plan = this.planStore.getPlan(source.id, source.id);
		const brief = buildHandoffBrief({
			conversation: {
				id: source.id,
				title: source.title,
				engine: source.engine ?? this.engine,
				messages: source.messages,
			},
			...(plan?.steps ? { planSteps: plan.steps.map((step) => ({ text: step.content, status: step.status })) } : {}),
			...(summary ? { summary } : {}),
		});

		const target = this.createEmptyConversation(source.title, false);
		const at = Date.now();
		target.cwd = source.cwd ?? this.cwd;
		target.engine = targetEngine;
		target.handoffFrom = { conversationId: source.id, engine: source.engine ?? this.engine, at };
		// 简报作为一条卡片消息落库：用户看得见带了什么，首轮上下文由重建机制注入同一条文本。
		target.messages = [
			{
				id: `handoff-${at}`,
				role: "user",
				content: [{ type: "text", text: renderHandoffPrompt(brief, this.lang === "zh" ? "zh" : "en") }],
				timestamp: at,
				customType: "handoff",
			},
		];
		target.pendingContextRebuild = true;
		this.conversations.set(target.id, target);
		this.activeConvId = target.id;
		if (!target.isEphemeral) await this.store.saveConversation(target.cwd, target);
		this.emitConversations();
		this.flushSnapshot();
		this.emitNotice(
			"info",
			`已交接给 ${targetEngine}（只带简报与最近几轮，原对话保留）`,
			`Handed off to ${targetEngine} (brief + recent turns only; source kept)`,
		);
		return target.id;
	}
	async setDelegateMode(enabled: boolean, conversationId?: string): Promise<void> {
		const conv = this.conversations.get(conversationId ?? this.activeConvId);
		if (!conv || conv.delegateMode === enabled) return;
		conv.delegateMode = enabled;
		conv.updatedAt = Date.now();
		this.conversationDriver(conv).setDelegateMode?.(enabled);
		const notice = delegateNoticeText(enabled);
		this.emitNotice("info", notice.text, notice.textEn);
		if (!conv.isEphemeral) void this.store.saveConversation(conv.cwd ?? this.cwd, conv).catch(() => undefined);
		this.flushSnapshot();
	}

	async renameConversation(id: string, name: string): Promise<void> {
		const trimmed = (name ?? "").trim();
		if (!trimmed) return;
		const { conv, cwd: targetCwd } = this.resolveConversationAcrossProjects(id);
		if (conv) {
			const convCwd = conv.cwd ?? targetCwd ?? this.cwd;
			conv.cwd = convCwd;
			conv.title = trimmed;
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(convCwd, conv);
			}
			if (this.stateStore) {
				this.stateStore.saveSessionTitle(convCwd, id, trimmed);
			}
			this.emitConversations();
			this.flushSnapshot();
			if (normalizePathKey(convCwd) !== normalizePathKey(this.cwd)) {
				void this.pushSessionsForCwd(convCwd);
			} else {
				void this.refreshSessions();
			}
		}
	}

	async renameSession(path: string, name: string): Promise<void> {
		const trimmed = (name ?? "").trim();
		if (!trimmed) return;
		const id = path.trim() || this.activeConvId;
		const resolved = this.resolveConversationAcrossProjects(id);
		const conv = resolved.conv ?? (this.activeConvId === id ? this.activeConv : null);
		if (conv) {
			const convCwd = conv.cwd ?? resolved.cwd ?? this.cwd;
			conv.cwd = convCwd;
			conv.title = trimmed;
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(convCwd, conv);
			}
			if (this.stateStore) {
				this.stateStore.saveSessionTitle(convCwd, conv.id, trimmed);
			}
			this.emitConversations();
			this.flushSnapshot();
			if (normalizePathKey(convCwd) !== normalizePathKey(this.cwd)) {
				void this.pushSessionsForCwd(convCwd);
			} else {
				void this.refreshSessions();
			}
		}
	}

	async deleteSession(path: string): Promise<void> {
		const targetId = path.trim() || this.activeConvId;
		const knownCwd =
			this.sessionCwdById.get(targetId) ??
			this.conversations.get(targetId)?.cwd ??
			(this.conversations.has(targetId) ? this.cwd : this.store.findConversationById(targetId)?.cwd) ??
			this.cwd;
		if (this.conversations.has(targetId)) {
			await this.dismissConversation(targetId, true, true);
		}
		await this.store.deleteConversation(knownCwd, targetId);
		this.planStore.setPlan(targetId, [], null, targetId, null);
		this.flushSnapshot();
		if (normalizePathKey(knownCwd) !== normalizePathKey(this.cwd)) {
			void this.pushSessionsForCwd(knownCwd);
		} else {
			void this.refreshSessions();
		}
	}

	async deleteProjectSessions(projectCwd: string): Promise<void> {
		const targetKey = normalizePathKey(projectCwd);
		const protectedIds = new Set<string>();
		let activeRemoved = false;

		for (const conv of Array.from(this.conversations.values())) {
			const convKey = normalizePathKey(conv.cwd ?? this.cwd);
			if (convKey !== targetKey) continue;
			const isRunning = Boolean(this.activeTurns.has(conv.id) || conv.subagentStreaming);
			if (isRunning) {
				protectedIds.add(conv.id);
				continue;
			}
			const driver = this.conversationDrivers.get(conv.id);
			if (driver && driver !== this.driver) {
				try {
					void driver.dispose();
				} catch {}
			}
			this.conversationDrivers.delete(conv.id);
			this.conversations.delete(conv.id);
			this.uiBridge.release(conv.id);
			this.sessionDrafts.delete(conv.id);
			this.sessionCwdById.delete(conv.id);
			if (this.activeConvId === conv.id) activeRemoved = true;
		}

		if (activeRemoved) {
			const remaining = Array.from(this.conversations.values()).filter(
				(c) => normalizePathKey(c.cwd ?? this.cwd) === normalizePathKey(this.cwd) && !c.isSubagent,
			);
			if (remaining.length > 0) {
				this.activateConversation(remaining[0]);
			} else {
				this.activateConversation(this.createEmptyConversation("新对话", false));
			}
		}

		let deletedCount = 0;
		for (const conv of this.store.listConversations(projectCwd)) {
			if (protectedIds.has(conv.id)) continue;
			await this.store.deleteConversation(projectCwd, conv.id);
			this.sessionCwdById.delete(conv.id);
			deletedCount++;
		}

		if (normalizePathKey(projectCwd) === normalizePathKey(this.cwd)) {
			this.emitConversations();
			this.flushSnapshot();
			await this.refreshSessions();
		} else {
			await this.pushSessionsForCwd(projectCwd);
		}

		if (protectedIds.size > 0) {
			this.emitNotice(
				"warning",
				`已删除 ${deletedCount} 条对话记录，另有 ${protectedIds.size} 条正在后台运行的对话未删除`,
				`Deleted ${deletedCount} transcript(s); ${protectedIds.size} running in background were kept`,
			);
		} else if (deletedCount > 0) {
			this.emitNotice("info", `已删除 ${deletedCount} 条对话记录`, `Deleted ${deletedCount} transcript(s)`);
		}
	}

	async dismissConversation(id: string, withFinishedSubagents = false, force = false): Promise<void> {
		const conv = this.conversations.get(id);
		if (!conv) return;

		if (withFinishedSubagents) {
			const kids = Array.from(this.conversations.values()).filter(
				(c) => c.isSubagent && c.subagentParentId === id && !c.subagentStreaming,
			);
			for (const kid of kids) {
				await this.dismissConversation(kid.id, false, force);
			}
		}

		if (conv.isSubagent && conv.subagentStreaming) {
			await this.stopSubagent(id);
		}
		if (this.activeTurns.has(id)) await this.abortConversation(id);
		this.askWaiter.cancelConversation(id, "Conversation dismissed");
		const driver = this.conversationDrivers.get(id);
		if (driver && driver !== this.driver) {
			try {
				void driver.dispose();
			} catch {}
		}
		this.conversationDrivers.delete(id);
		this.conversations.delete(id);
		// 对话没了，插件命令 / 扩展写的桌面部到此为止（条目只有这一个回收时机）。
		this.uiBridge.release(id);
		this.sessionDrafts.delete(id);

		if (this.activeConvId === id) {
			const curKey = normalizePathKey(this.cwd);
			const curConvs = Array.from(this.conversations.values()).filter(
				(c) => normalizePathKey(c.cwd ?? this.cwd) === curKey,
			);
			const nonSubagents = curConvs.filter((c) => !c.isSubagent);
			if (nonSubagents.length > 0) {
				this.activateConversation(nonSubagents[0]);
			} else if (curConvs.length > 0) {
				this.activateConversation(curConvs[0]);
			} else {
				await this.newChat();
				return;
			}
		}
		this.emitConversations();
		this.flushSnapshot();
		void this.refreshSessions();
	}

	async dismissFinishedSubagents(parentId?: string): Promise<void> {
		const targets = Array.from(this.conversations.values()).filter(
			(c) => c.isSubagent && !c.subagentStreaming && (!parentId || c.subagentParentId === parentId),
		);
		for (const t of targets) {
			await this.dismissConversation(t.id, false, true);
		}
	}

	async pinSession(path: string, pinned: boolean): Promise<void> {
		const targetId = path.trim() || this.activeConvId;
		await this.setConversationPinned(targetId, pinned);
	}

	async setConversationPinned(id: string, pinned: boolean): Promise<void> {
		const { conv, cwd: targetCwd } = this.resolveConversationAcrossProjects(id);
		if (conv) {
			const convCwd = conv.cwd ?? targetCwd ?? this.cwd;
			conv.cwd = convCwd;
			conv.pinned = pinned;
			if (!conv.isEphemeral) {
				await this.store.pinConversation(convCwd, id, pinned);
			}
			if (this.stateStore) {
				this.stateStore.setSessionPinned(convCwd, id, pinned);
			}
			this.emitConversations();
			this.flushSnapshot();
			if (normalizePathKey(convCwd) !== normalizePathKey(this.cwd)) {
				void this.pushSessionsForCwd(convCwd);
			} else {
				void this.refreshSessions();
			}
		}
	}

	saveDraft(sessionId: string, text: string, ts: number, attachments?: QueuedPromptAttachment[]): void {
		const refs = normalizeDraftAttachments(attachments);
		if (!text && refs.length === 0) {
			this.sessionDrafts.delete(sessionId);
		} else {
			this.sessionDrafts.set(sessionId, { text, attachments: refs, ts: ts || Date.now() });
		}
	}

	async rollbackSession(messageId: string, conversationId?: string, _restoreWorkspace?: boolean): Promise<void> {
		await rollbackUniversalSession(this.transcriptEditHost(), messageId, conversationId);
	}

	async persistConversation(id: string): Promise<void> {
		const conv = this.conversations.get(id) ?? (this.activeConvId === id ? this.activeConv : null);
		if (!conv) {
			this.emitNotice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
			return;
		}
		if (!conv.isEphemeral) {
			this.emitNotice(
				"info",
				`对话「${conv.title}」已是持久化对话，无需固化`,
				`Conversation "${conv.title}" is already persistent`,
			);
			return;
		}
		conv.isEphemeral = false;
		await this.settleTranscript(conv, false);
		this.emitNotice(
			"info",
			`临时对话「${conv.title}」已转为正式对话`,
			`Ephemeral conversation "${conv.title}" persisted`,
		);
	}

	async forkSession(messageId: string, position: "before" | "at" = "before", targetConvId?: string): Promise<void> {
		let targetConv = targetConvId ? this.resolveConversationAcrossProjects(targetConvId).conv : undefined;
		if (!targetConv) {
			targetConv = this.activeConv;
		}

		const idx = targetConv.messages.findIndex((m) => m.id === messageId);
		if (idx < 0) {
			this.emitNotice("error", "找不到指定的消息节点（可能不在当前分支）", "Message node to fork from not found");
			this.flushSnapshot();
			return;
		}

		const count = position === "at" ? idx + 1 : idx;
		const forkedMessages = structuredClone(targetConv.messages.slice(0, count));
		const forkedConv = this.createEmptyConversation(`${targetConv.title} (分支)`, Boolean(targetConv.isEphemeral));
		forkedConv.cwd = targetConv.cwd ?? this.cwd;
		forkedConv.messages = forkedMessages;
		if (forkedMessages.length > 0) {
			forkedConv.updatedAt = Date.now();
		}

		const sourceDriver = this.conversationDriver(targetConv);
		const isTailFork = count === targetConv.messages.length;
		if (isTailFork && targetConv.driverSessionId && typeof sourceDriver.forkSession === "function") {
			try {
				const forkedSid = await sourceDriver.forkSession(targetConv.driverSessionId);
				if (forkedSid) {
					forkedConv.driverSessionId = forkedSid;
				}
			} catch {}
		}
		if (!forkedConv.driverSessionId && forkedMessages.length > 0) {
			forkedConv.pendingContextRebuild = true;
		}

		this.conversations.set(forkedConv.id, forkedConv);
		this.activeConvId = forkedConv.id;
		await this.settleTranscript(forkedConv, false);
		this.emitNotice("info", "已从指定消息分叉新会话", "Forked new session from message");
	}

	async editMessage(messageId: string, text: string, attachments?: PromptAttachment[]): Promise<void> {
		if (this.isStreaming) {
			this.emitNotice(
				"warning",
				"当前轮次正在生成中，请等待完成或点击停止",
				"Generation in progress, please wait or abort",
			);
			return;
		}

		const trimmed = text.trim();
		const hasAttachments = Boolean(attachments && attachments.length > 0);
		if (!trimmed && !hasAttachments) {
			this.emitNotice("warning", "编辑内容为空，已取消", "Edited content is empty — cancelled");
			this.flushSnapshot();
			return;
		}

		const conv = this.activeConv;
		const idx = conv.messages.findIndex((m) => m.id === messageId);
		if (idx < 0) {
			this.emitNotice("warning", "找不到要编辑的消息", "Message to edit not found");
			this.flushSnapshot();
			return;
		}

		let cutIdx = idx;
		while (
			cutIdx > 0 &&
			conv.messages[cutIdx - 1]?.role === "custom" &&
			(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
		) {
			cutIdx--;
		}
		conv.messages.splice(cutIdx);
		conv.driverSessionId = undefined;
		conv.pendingContextRebuild = false;
		const context = buildRebuiltContext(conv.messages);
		conv.updatedAt = Date.now();
		const activeTurn = this.activeTurns.get(conv.id);
		if (activeTurn) {
			activeTurn.steeringQueue.length = 0;
			activeTurn.followUpQueue.length = 0;
		}
		if (!conv.isEphemeral) {
			await this.store.saveConversation(conv.cwd ?? this.cwd, conv);
		}
		this.emitConversations();
		if (conv.messages.length > 0) this.flushSnapshot();
		void this.refreshSessions();

		await this.prompt(text, attachments, undefined, conv, context);
	}

	private sessionConversations(targetCwd: string): UniversalConversation[] {
		const targetKey = normalizePathKey(targetCwd);
		const memoryConvs = Array.from(this.conversations.values()).filter(
			(c) => normalizePathKey(c.cwd ?? this.cwd) === targetKey,
		);
		const diskConvs = this.store.listConversations(targetCwd);
		const convMap = new Map<string, UniversalConversation>();
		for (const c of diskConvs) {
			convMap.set(c.id, c);
		}
		for (const c of memoryConvs) {
			convMap.set(c.id, c);
		}
		for (const c of convMap.values()) {
			const savedTitle = this.stateStore?.getSessionTitle(targetCwd, c.id);
			if (savedTitle && !UniversalSession.isDefaultTitle(savedTitle)) {
				c.title = savedTitle;
			}
		}
		return Array.from(convMap.values()).sort((a, b) => b.updatedAt - a.updatedAt);
	}

	private emitConversations(): UniversalConversation[] {
		const allList = this.sessionConversations(this.cwd);
		const listed = allList.filter((c) => {
			const isStreaming = Boolean(this.activeTurns.has(c.id) || c.subagentStreaming);
			if (isStreaming || c.pinned || c.isSubagent || c.isEphemeral) return true;
			if (!UniversalSession.isDefaultTitle(c.title)) return true;
			if (c.messages.length > 0) return true;
			return this.engineActive && c.id === this.activeConvId;
		});
		// ConversationSummary 是单源协议；会话身份（sessionId=会话 id）必须带上，
		// 否则客户端无法把「运行中对话」和「历史会话」认成同一条，左栏会重复一遍。
		// rowKind：只有真的已进 `sendSessionList` 历史行的会话才标 `hasHistoryRow: true`，
		// 新建空白对话还没有历史行，由 `conversationRowKind` 判为 `open` 在左栏自占一行。
		const subagentParentIds = new Set(listed.map((c) => c.subagentParentId).filter((id): id is string => Boolean(id)));
		const questionsByConversation = new Map(
			this.askWaiter.list().map((question) => [question.conversationId, question]),
		);
		const editedAtById = new Map(listed.map((c) => [c.id, lastUserMessageAt(c.messages)]));
		const convs: ConversationSummary[] = listed.map((c) => ({
			id: c.id,
			title: c.title,
			cwd: this.cwd,
			messageCount: c.messages.length,
			isStreaming: Boolean(this.activeTurns.has(c.id) || c.subagentStreaming),
			isSubagent: Boolean(c.isSubagent),
			pinned: Boolean(c.pinned),
			sessionId: c.id,
			...(c.handoffFrom
				? { handoffFrom: { conversationId: c.handoffFrom.conversationId, engine: c.handoffFrom.engine } }
				: {}),
			...(questionsByConversation.has(c.id)
				? {
						hasQuestion: true,
						questionId: questionsByConversation.get(c.id)!.id,
						questionTitle: questionsByConversation.get(c.id)!.questions[0]?.question,
					}
				: {}),
			modified: c.updatedAt,
			...(editedAtById.get(c.id) ? { editedAt: editedAtById.get(c.id) } : {}),
			rowKind: conversationRowKind({
				isStreaming: Boolean(this.activeTurns.has(c.id) || c.subagentStreaming),
				isSubagent: c.isSubagent,
				parentId: c.subagentParentId,
				pinned: c.pinned,
				isEphemeral: c.isEphemeral,
				hasQuestion: questionsByConversation.has(c.id),
				// 「已发出去的」而不是「该发的」：`hasHistoryRow` 的判据不看 `limit`，拿它收口会让
				// 超出当前页的对话在左栏两行都不出（历史行被截断、运行行又被判为 history）。
				hasHistoryRow: this.sentHistory.sentFor(normalizePathKey(this.cwd)).has(c.id),
				forceOpen: subagentParentIds.has(c.id),
			}),
			...(c.isEphemeral ? { isEphemeral: true as const } : {}),
			...(c.subagentParentId ? { parentId: c.subagentParentId } : {}),
			...(c.subagentReadOnly ? { readOnly: true as const } : {}),
			...(c.subagentType ? { agentPreset: c.subagentType } : {}),
			...(c.subagentError ? { error: c.subagentError } : {}),
		}));
		const elsewhere = this.elsewhereProvider?.() ?? [];
		this.send({
			type: "conversations",
			conversations: convs,
			activeId: this.activeConvId,
			...(elsewhere.length > 0 ? { elsewhere } : {}),
		});
		if (this.lastPluginConversationId !== this.activeConvId) {
			this.lastPluginConversationId = this.activeConvId;
			this.onConversationChanged?.();
		}
		// 与 core 的 `pushConversations() → uiBridge.refresh()` 同一口径（切到没有条目的对话也要清空面板）。
		this.uiBridge.refresh();
		return allList;
	}

	async refreshSessions(): Promise<void> {
		// 顺序不能反：先算出「这一帧真正会发出去的历史行」并记账，再出 `conversations` 帧。
		// 反过来就会出现「裁决为 history，但历史行没发」—— 超出当前页的对话两行都不画。
		const frame = this.historyRowsFor(this.cwd, this.sessionConversations(this.cwd));
		this.sentHistory.note(normalizePathKey(this.cwd), frame.rows);
		this.emitConversations();
		this.sendSessionList(this.cwd, frame);
	}

	private readonly sessionCwdById = new Map<string, string>();
	/** 「上一帧真正发出去的历史行」：`rowKind` 只读它（已发 ≠ 该发）。 */
	private readonly sentHistory = new SentHistoryRows();
	private readonly sessionListLimits = new Map<string, number>();
	setSessionListLimit(cwd: string, limit?: number): number {
		const key = normalizePathKey(cwd);
		if (typeof limit === "number" && Number.isFinite(limit))
			this.sessionListLimits.set(key, Math.max(20, Math.min(5000, Math.floor(limit))));
		return this.sessionListLimits.get(key) ?? 200;
	}

	async pushSessionsForCwd(targetCwd: string): Promise<void> {
		try {
			const frame = this.historyRowsFor(targetCwd, this.sessionConversations(targetCwd));
			this.sentHistory.note(normalizePathKey(targetCwd), frame.rows);
			this.sendSessionList(targetCwd, frame);
		} catch {
			this.emitNotice(
				"error",
				"无法读取项目历史会话，请检查目录权限后重试。",
				"Could not read project sessions. Check directory permissions and retry.",
			);
		}
	}

	private sendSessionList(targetCwd: string, frame: HistoryRowsPage) {
		this.send({ type: "sessions", sessions: frame.rows, cwd: targetCwd, hasMore: frame.hasMore });
	}

	/** 这一轮历史行：返回的就是会发出去的那一页（截断 + `hasMore` 与记账同源）。 */
	private historyRowsFor(targetCwd: string, allList: UniversalConversation[]): HistoryRowsPage {
		for (const c of allList) this.sessionCwdById.set(c.id, targetCwd);
		const sources: HistoryRowSource[] = allList
			.filter((c) => UniversalSession.hasHistoryRow(c))
			.map((c) => {
				const firstText = c.messages.find((m) => m.role === "user")?.content.find((b) => b.type === "text");
				const firstMsg =
					firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
						? (firstText as UiTextBlock).text
						: c.title;
				// `updatedAt` 是「最近活动」：引擎在流式输出里会一直推它，不能当排序键。
				const editedAt = lastUserMessageAt(c.messages);
				return {
					id: c.id,
					title: c.title,
					updatedAt: c.updatedAt,
					...(editedAt ? { editedAt } : {}),
					pinned: c.pinned,
					firstMessage: firstMsg,
					messageCount: c.messages.length,
					displayName: this.resolveSessionDisplayName(c, firstMsg),
				};
			});
		return historyRowsPage(sources, targetCwd, this.setSessionListLimit(targetCwd));
	}

	resolveSessionDisplayName(conv: UniversalConversation, firstMsg: string): string {
		if (conv.title && !UniversalSession.isDefaultTitle(conv.title)) {
			return conv.title;
		}
		if (firstMsg && !UniversalSession.isDefaultTitle(firstMsg)) {
			const t = firstMsg.trim().replace(/\s+/g, " ");
			return t.length > 30 ? `${t.slice(0, 30)}…` : t;
		}
		return conv.title || (this.lang === "zh" ? "新对话" : "New chat");
	}

	async pushProjects(): Promise<void> {
		if (typeof this.stateStore?.getRecentProjects !== "function") return;
		const projects = await this.stateStore.getRecentProjects(this.clientId);
		this.send({ type: "projects", projects });
	}

	async removeProject(path: string): Promise<void> {
		if (typeof this.stateStore?.removeProject !== "function") return;
		this.stateStore.removeProject(this.clientId, path);
		await this.pushProjects();
	}

	async renameProject(path: string, name: string): Promise<void> {
		if (typeof this.stateStore?.saveProjectName !== "function") return;
		this.stateStore.saveProjectName(path, name);
		await this.pushProjects();
	}

	async searchSessions(query: string, reqId: number): Promise<void> {
		const q = query.trim().toLowerCase();
		if (!q) {
			this.send({ type: "session_search_results", reqId, query, ok: true, results: [] });
			return;
		}
		try {
			const memoryConvs = Array.from(this.conversations.values());
			const diskConvs = this.store.listConversations(this.cwd);
			const convMap = new Map<string, UniversalConversation>();
			for (const c of diskConvs) {
				convMap.set(c.id, c);
			}
			for (const c of memoryConvs) {
				convMap.set(c.id, c);
			}

			const results: SessionSearchResult[] = [];
			for (const conv of convMap.values()) {
				const titleMatches = conv.title.toLowerCase().includes(q);
				const anchors: { role: string; timestamp: number }[] = [];
				let anyMessageMatches = false;

				for (const m of conv.messages) {
					let msgText = "";
					for (const b of m.content) {
						if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
							msgText += (b as UiTextBlock).text + "\n";
						}
					}
					if (msgText.toLowerCase().includes(q)) {
						anyMessageMatches = true;
						anchors.push({
							role: m.role,
							timestamp: m.timestamp ?? conv.updatedAt,
						});
					}
				}

				if (titleMatches || anyMessageMatches) {
					const firstUser = conv.messages.find((m) => m.role === "user");
					const firstText = firstUser?.content.find((b) => b.type === "text");
					const firstMsg =
						firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
							? (firstText as UiTextBlock).text
							: conv.title;

					results.push({
						path: conv.id,
						sessionId: conv.id,
						name: conv.title,
						displayName: this.resolveSessionDisplayName(conv, firstMsg),
						firstMessage: firstMsg,
						messageCount: conv.messages.length,
						modified: conv.updatedAt,
						source: "web",
						anchors: anchors.slice(0, 10),
					});
				}
			}

			results.sort((a, b) => b.modified - a.modified);
			const payload: ServerMessage = {
				type: "session_search_results",
				reqId,
				query,
				ok: true,
				results: results.slice(0, 50),
			};
			(payload as Record<string, unknown>).hits = payload.results;
			this.send(payload);
		} catch {
			this.send({ type: "session_search_results", reqId, query, ok: false, results: [] });
		}
	}

	async listFiles(path?: string): Promise<void> {
		await this.files.listFiles(path);
	}

	async searchFiles(query: string, reqId: number, scope?: string): Promise<void> {
		await this.files.searchFiles(query, reqId, scope);
	}

	async readFile(path: string): Promise<void> {
		await this.files.readFile(path);
	}

	async writeFile(path: string, text: string): Promise<void> {
		await this.files.writeFile(path, text);
	}

	async uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void> {
		await this.files.uploadFile(dirPath, name, data, uploadId);
	}

	async createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void> {
		await this.files.createEntry(dir, name, kind);
	}

	async renameEntry(path: string, newName: string): Promise<void> {
		await this.files.renameEntry(path, newName);
	}

	async deleteEntry(path: string): Promise<void> {
		await this.files.deleteEntry(path);
	}

	async copyEntry(src: string, destDir: string, move?: boolean): Promise<void> {
		await this.files.copyEntry(src, destDir, move);
	}

	async revealEntry(path: string): Promise<void> {
		await this.files.revealEntry(path);
	}

	async openDefaultEntry(path: string): Promise<void> {
		await this.files.openDefaultEntry(path);
	}

	async scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void> {
		await this.files.scmQuery(kind, reqId, opts);
	}

	getTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	getUserTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	findTerminalManager(
		terminalId: string,
		_conversationId?: string,
		ownerKind?: "client" | "conversation",
	): TerminalManagerLike | undefined {
		if (ownerKind === "conversation") return undefined;
		return this.terminals.has(terminalId) ? this.terminals : undefined;
	}

	getTerminalCwd(): string {
		return this.cwd;
	}

	async killBackgroundServer(taskId?: string): Promise<boolean> {
		if (taskId?.startsWith("job:")) return (await this.backgroundTasks?.killJob(this.clientId, taskId)) ?? false;
		return false;
	}

	async killAllBackgroundServers(): Promise<string[]> {
		const killed = await this.bg.killAll();
		this.bg.push();
		return killed;
	}

	async listBgServers(): Promise<void> {
		this.bg.push();
	}

	async cleanBackgroundLeftovers(minutesOverride?: number): Promise<string[]> {
		// 阈值解析单源在 `bg-servers.resolveCleanupThresholdMs`（入参 > 设置项 > 兜底），与 core 适配器同口径。
		return this.bg.clean(minutesOverride);
	}

	private isModelCompatible(modelId: string): boolean {
		if (!modelId) return false;
		if (this.modelsMap.size === 0) return true;
		return this.modelsMap.has(modelId);
	}

	private pickCompatibleFallbackModel(): string | undefined {
		const engineDef = this.stateStore?.getDefaultModel(this.engine)?.trim();
		if (engineDef && this.isModelCompatible(engineDef)) return engineDef;
		if (this.modelsMap.has("default")) return "default";
		return this.firstModelListId;
	}

	private async applyModelToDrivers(modelId: string): Promise<void> {
		const remembered = getModelThinkingLevelFromSettings(modelId, this.agentDir);
		if (remembered) {
			this.thinkingLevel = remembered;
		}
		const drivers = new Set<BaseAgentDriver>([this.driver, ...this.conversationDrivers.values()]);
		for (const driver of drivers) {
			if (driver.setModel) await driver.setModel(modelId);
			if (typeof driver.getSupportedThinkingLevels === "function") {
				const supported = driver.getSupportedThinkingLevels(modelId);
				if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
					this.thinkingLevel = clampThinkingLevelToSupported(supported, this.thinkingLevel);
				}
			}
			if (typeof driver.setThinkingLevel === "function") {
				driver.setThinkingLevel(this.thinkingLevel);
			}
		}
	}

	async listModels(refresh = false): Promise<void> {
		if (this.driver.listModels) {
			const models = await this.driver.listModels(refresh);
			this.modelsMap.clear();
			const modelInfos: ModelInfo[] = models.map((m) => {
				const hasSlash = m.id.includes("/");
				const provider = m.provider ?? (hasSlash ? m.id.split("/")[0] : this.driver.id);
				const bareId = hasSlash ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
				const baseWire = toWireModel({
					id: bareId,
					name: m.name,
					provider,
					reasoning: m.reasoning ?? false,
					input: m.input ?? (m.vision ? ["image"] : []),
				});
				const wire: ModelInfo = {
					...baseWire,
					...(m.input ? { input: [...m.input] } : {}),
					...(m.supportedThinkingLevels ? { supportedThinkingLevels: [...m.supportedThinkingLevels] } : {}),
					...(m.defaultThinkingLevel ? { defaultThinkingLevel: m.defaultThinkingLevel } : {}),
					...(typeof m.contextWindow === "number" && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
					...(m.contextWindowSource ? { contextWindowSource: m.contextWindowSource } : {}),
					...(m.discoverySource ? { discoverySource: m.discoverySource } : {}),
				};
				const entry = { ...wire, id: bareId };
				this.modelsMap.set(wire.id, entry);
				this.modelsMap.set(bareId, entry);
				return wire;
			});
			this.modelsListed = true;
			this.firstModelListId = modelInfos[0]?.id;
			this.send({
				type: "models",
				models: modelInfos,
			});
			if (modelInfos.length > 0 && !this.isModelCompatible(this.currentModel)) {
				const prevModel = this.currentModel;
				const fallback = this.pickCompatibleFallbackModel();
				if (fallback && fallback !== this.currentModel) {
					this.currentModel = fallback;
					await this.applyModelToDrivers(fallback);
					const info = this.resolveCurrentModelInfo();
					if (prevModel && prevModel !== "default") {
						this.emitNotice(
							"info",
							`检测到模型「${prevModel}」与当前引擎不兼容，已自动切换为默认模型「${info.name}」`,
							`Model "${prevModel}" is incompatible with the current engine; switched to default model "${info.name}"`,
						);
					}
				}
			}
			this.flushSnapshot();
		}
	}

	async setModel(modelId: string): Promise<void> {
		modelId = this.driver.normalizeModelId?.(modelId) ?? modelId;
		this.currentModel = modelId;
		if (this.stateStore) {
			this.stateStore.saveProjectModel(this.clientId, this.cwd, modelId, this.engine);
		}
		await this.applyModelToDrivers(modelId);
		const supportedLevels = this.driver.getSupportedThinkingLevels?.(modelId) ?? [];
		if (supportedLevels.length > 0 && !supportedLevels.includes(this.thinkingLevel)) {
			const fallbackLevel =
				(this.driver as { getDefaultThinkingLevel?: (id?: string) => string }).getDefaultThinkingLevel?.(modelId) ??
				(supportedLevels.includes("medium") ? "medium" : supportedLevels[0]);
			if (fallbackLevel) {
				this.setThinking(fallbackLevel);
			}
		}
		const info = this.resolveCurrentModelInfo();
		this.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
		this.flushSnapshot();
	}

	async setDefaultModel(modelId: string): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveDefaultModel(modelId, this.engine);
		}
		this.send({ type: "default_model", modelId });
		this.emitNotice(
			"info",
			`🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
			`🌍 Global default model set to ${modelId}`,
		);
		this.flushSnapshot();
	}

	pushDefaultModel(): void {
		const defModel = this.stateStore?.getDefaultModel(this.engine);
		this.send({ type: "default_model", modelId: defModel || null });
	}

	clearDefaultModel(): void {
		if (this.stateStore) {
			this.stateStore.saveDefaultModel("", this.engine);
		}
		this.send({ type: "default_model", modelId: null });
		this.emitNotice("info", "🌍 已清除全局默认模型", "🌍 Global default model cleared");
		this.flushSnapshot();
	}

	setThinking(level: string): void {
		this.thinkingLevel = level;
		for (const driver of new Set([this.driver, ...this.conversationDrivers.values()])) {
			if (typeof driver.setThinkingLevel === "function") driver.setThinkingLevel(level);
		}
		if (this.currentModel) {
			saveModelThinkingLevelToSettings(this.currentModel, level, this.agentDir);
		}
		this.flushSnapshot();
	}

	async setCwd(path: string): Promise<void> {
		assertEngineWorkspaceSupported(this.sandboxes, path, this.engine);
		if (this.switchingProject) throw new Error("Workspace switch already in progress");
		this.switchingProject = true;
		try {
			for (const id of this.subagentDrivers.keys()) await this.stopSubagent(id);
			const prevCwd = this.cwd;
			for (const conv of this.conversations.values()) {
				if (!conv.cwd) conv.cwd = prevCwd;
			}
			this.projectGeneration++;
			this.cwd = path;
			if ([...this.conversationDrivers.values()].includes(this.driver)) {
				const template = this.freshDriver(path);
				if (template && template !== this.driver) {
					this.configureDriver(template);
					this.driver = template;
				}
			}
			this.driver.setCwd(path);

			const existing = this.store.listConversations(this.cwd);
			if (existing.length > 0) {
				for (const conv of existing) {
					if (!conv.cwd) conv.cwd = this.cwd;
					if (!this.conversations.has(conv.id)) {
						this.conversations.set(conv.id, conv);
					}
				}
				this.activateConversation(this.conversations.get(existing[0].id) ?? existing[0]);
			} else {
				const inMemForCwd = Array.from(this.conversations.values()).filter(
					(c) => normalizePathKey(c.cwd ?? this.cwd) === normalizePathKey(this.cwd),
				);
				if (inMemForCwd.length > 0) {
					this.activateConversation(inMemForCwd[0]);
				} else {
					this.activateConversation(this.createEmptyConversation("新对话"));
				}
			}

			await this.refreshSessions();
			await this.refreshWorktreeInfo();
			if (typeof this.stateStore?.remember === "function") {
				this.stateStore.remember(this.clientId, path, { promote: false });
			}
			void this.pushProjects();
			const savedModel =
				this.stateStore?.getProjectModel(this.clientId, path, this.engine) ??
				this.stateStore?.getDefaultModel(this.engine);
			const targetModel =
				savedModel && (!this.modelsListed || this.isModelCompatible(savedModel))
					? savedModel
					: this.modelsListed && !this.isModelCompatible(this.currentModel)
						? this.pickCompatibleFallbackModel()
						: undefined;
			if (targetModel && targetModel !== this.currentModel) {
				void this.setModel(targetModel).catch(() => {});
			}
			this.flushSnapshot();
		} finally {
			this.switchingProject = false;
		}
	}

	async setWorkspaceRoots(roots?: string[]): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveWorkspaceRoots(this.clientId, this.cwd, roots ?? []);
		}
		this.flushSnapshot();
	}

	async refreshWorktreeInfo(): Promise<void> {
		const cwd = this.cwd;
		const info = await getWorktreeContext(cwd);
		if (this.cwd !== cwd) return;
		this.worktreeInfo = info;
		this.flushSnapshot();
	}

	pageCall(req: PageCallRequest, signal: { aborted?: boolean }, _conversationId?: string): Promise<PageCallResult> {
		if (signal?.aborted) return Promise.resolve({ ok: false, error: "aborted" });
		if (this.disposed || this.sinks.size === 0) return Promise.resolve({ ok: false, error: "no active client" });
		return new Promise<PageCallResult>((resolve) => {
			const timeoutMs =
				typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? Math.min(req.timeoutMs, 120_000) : 30_000;
			const id = `upage-${++this.pageCallSeq}-${Date.now()}`;
			const timer = setTimeout(() => {
				if (this.pendingPageCalls.delete(id)) {
					resolve({ ok: false, error: "page_request timed out" });
				}
			}, timeoutMs);
			this.pendingPageCalls.set(id, { resolve, timer });
			this.send({ type: "page_request", id, op: req.op, args: req.args, target: req.target, timeoutMs });
		});
	}

	resolvePageCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		const entry = this.pendingPageCalls.get(id);
		if (!entry) return;
		this.pendingPageCalls.delete(id);
		clearTimeout(entry.timer);
		entry.resolve(ok ? { ok: true, result } : { ok: false, error: error?.trim() || "page_request failed" });
	}

	/**
	 * 手机操控的发起端（与 `pageCall` 同一手法）：帧发给本客户端连接，挂起表归会话。
	 * universal 引擎之前只有 `page_request`，`phone` 工具因此没有可调的口——这里补齐。
	 */
	phoneCall(req: PhoneCallRequest, signal: { aborted?: boolean }, _conversationId?: string): Promise<PhoneCallResult> {
		if (signal?.aborted) return Promise.resolve({ ok: false, error: "aborted" });
		if (this.disposed || this.sinks.size === 0) return Promise.resolve({ ok: false, error: "no active client" });
		return new Promise<PhoneCallResult>((resolve) => {
			const timeoutMs = normalizePhoneBridgeTimeoutMs(req.timeoutMs);
			const id = `uphone-${++this.phoneCallSeq}-${Date.now()}`;
			const timer = setTimeout(() => {
				if (this.pendingPhoneCalls.delete(id)) {
					resolve({ ok: false, error: "phone_request timed out" });
				}
			}, timeoutMs);
			this.pendingPhoneCalls.set(id, { resolve, timer });
			this.send({ type: "phone_request", id, op: req.op, args: req.args, timeoutMs });
		});
	}

	resolvePhoneCall(id: string, ok: boolean, result?: unknown, error?: string): void {
		const entry = this.pendingPhoneCalls.get(id);
		if (!entry) return;
		this.pendingPhoneCalls.delete(id);
		clearTimeout(entry.timer);
		entry.resolve(ok ? { ok: true, result } : { ok: false, error: error?.trim() || "phone_request failed" });
	}

	/**
	 * 「这一轮要拼进正文的事实」：包成 `{key,text}` 并按指纹去重（与内核 `TurnRunner` 同口径）。
	 * 返回 `undefined` = 这一轮没有新事实（同一份内容已经说过）。
	 */
	private turnContextNoteFor(conversationId: string, text: string | undefined): TurnContextNote | undefined {
		const note = turnContextNoteOf(text);
		if (!note) {
			// 「这一轮没有事实」= 忘掉上次说过什么：并行结束再开始、认领释放再被认领时文案可能
			// 逐字相同，但那是**新的事实**（与内核 `TurnRunner` 同口径）。
			this.turnContextKeys.delete(conversationId);
			return undefined;
		}
		// 只判「该不该说」；记账留到 `sendPrompt()` 成功之后（`commitTurnContext`）。
		return this.turnContextKeys.get(conversationId) === note.key ? undefined : note;
	}

	/**
	 * 记账点：事实随这一轮的 prompt 真的送到了引擎。
	 *
	 * 与解析分开是刻意的：先投递、后记账。`sendPrompt()` 抛错时那一份事实模型一个字都没看到，
	 * 不能被当成说过了 —— 与内核 `TurnRunner.claimTurnContext` 同一口径。
	 */
	private commitTurnContext(conversationId: string, note: TurnContextNote | undefined): void {
		if (note) this.turnContextKeys.set(conversationId, note.key);
	}

	/** 工具桥接里的 `skill` 目录：磁盘发现的技能减去设置里禁用的那些。 */
	private bridgeSkills(cwd: string): SkillCatalogEntry[] {
		const disabled = new Set(this.stateStore?.getSettings(this.clientId)?.disabledSkills ?? []);
		return discoverDiskSkills({ cwd, agentDir: this.agentDir })
			.filter((s) => !s.disableModelInvocation && !disabled.has(s.name))
			.map((s) => ({
				name: s.name,
				description: s.description,
				filePath: s.filePath,
				...(s.source ? { source: s.source } : {}),
				...(s.scope ? { scope: s.scope } : {}),
			}));
	}

	private toolBridgeCandidates(cwd = this.cwd, conversationId = this.activeConvId) {
		const hostTools = buildKeelHostTools({
			cwd,
			ownerId: this.clientId,
			conversationId,
			// 派单：桥接给外部引擎的就是标准引擎那个 `conversation`（宿主侧模板/模型，issue #1079）。
			subagents: this.subagentHost,
			...(this.driver.capabilities.nativeAskUser ? {} : { askUser: this.askUserForConversation(conversationId) }),
			getLang: () => this.lang as ServerLang,
			pageCall: (req, signal, convId) => this.pageCall(req, signal, convId ?? conversationId),
			terminals: this.terminals,
			// 后台任务的工具面：**不在这里手写投影**。list/status/send_input/kill 的单源在
			// `server/bg-tasks/tool-face.ts`，这里只把「本客户端的注册表视图」交给它 —— 与标准引擎
			// 同一套隔离判据（`ClientJobs`），同一个工具在两种引擎下语义一致。
			// 以前这里是 `as unknown as BackgroundPort` 的假实现：`Boolean(promise)` 恒报成功、
			// 面板行（含端口行）被冒充成任务列表、status / send_input 压根没实现。
			background: () => {
				const tasks = this.backgroundTasks;
				if (!tasks) return undefined;
				return backgroundToolFace(tasks.registryFor(this.clientId));
			},
			// 定时任务：调度器只有一个，list/cancel 与标准引擎看到的是同一批任务。
			// `engine` 是本会话的引擎 id：任务要记住「谁建的」，否则无头时会被悄悄当成 pi。
			...(this.schedulerStore ? { schedule: { store: () => this.schedulerStore?.(), engine: () => this.engine } } : {}),
			// 并行认领表同理：一份表给所有引擎共用，跨引擎互斥才成立。
			...(this.claimStore
				? {
						claimFiles: {
							store: () => this.claimStore?.(),
							title: (id?: string) => this.conversations.get(id ?? "")?.title ?? "",
						},
					}
				: {}),
			// 取回被上下文打包外置的工具输出：objects 落在 agentDir/sessions 下。
			...(this.agentDir ? { obsRecall: { sessionsDir: join(this.agentDir, "sessions") } } : {}),
			// 画布：runtime/broadcaster 是服务端单源，工具只认 dataDir 与 cwd。
			canvas: { dataDir: this.dataDir },
			// 引擎自带插件行（DSH profile）：外部引擎经内部 MCP 调同一支工具，覆盖层落在 dataDir。
			...(this.dataDir ? { enginePlugin: { dataDir: () => this.dataDir } } : {}),
			// 全局记忆：共享进程单例，外部引擎经 Tool Bridge/MCP 复用同一份工作区+全局记忆。
			...(this.dataDir ? { memory: { service: getSharedMemoryService(this.dataDir) } } : {}),
			skills: () => this.bridgeSkills(cwd),
			// 工作树 / 沙盒：引擎无关，切工作区由本会话的 `setCwd` 落地。
			worktree: {
				getCwd: () => this.cwd,
				setCwd: (path) => this.setCwd(path),
				onChanged: () => this.refreshWorktreeInfo(),
			},
			sandbox: {
				sandboxes: this.sandboxes,
				getCwd: () => this.cwd,
				setCwd: (path) => this.setCwd(path),
				onSandboxesChanged: async () => {
					this.flushSnapshot();
				},
				getConversationId: () => conversationId,
				resetSandbox: (target) => this.sandboxes.reset(target),
				destroySandbox: (target) => this.sandboxes.destroy(target),
				applySandboxToSource: (target, revision) => this.sandboxes.applyToSource(target, revision),
			},
			// 手机：本会话自己的挂起表（帧走 `phone_request`，回包走 `resolvePhoneCall`）。
			phoneCall: (req, signal, convId) => this.phoneCall(req, signal, convId ?? conversationId),
		});
		return collectToolBridgeCandidates(hostTools, [this.pluginToolsProvider?.(cwd) ?? []]);
	}

	private buildInternalMcpTools(conversationId = this.activeConvId): InternalMcpToolDef[] {
		const cwd = this.conversations.get(conversationId)?.cwd ?? this.cwd;
		const config = resolveToolBridgeConfig(this.stateStore?.getSettingsSnapshot(this.clientId), this.engine);
		const selected = selectToolBridgeCandidates(this.toolBridgeCandidates(cwd, conversationId), config);
		const out: InternalMcpToolDef[] = [];
		for (const candidate of selected) {
			const tool = candidate.raw as ToolDefinition;
			if (!tool || !isInternalMcpToolEligible(tool.name)) continue;
			if (tool.name === "ask_user_question" && this.driver.capabilities.nativeAskUser) continue;
			if (
				tool.name === "ask_user_question" &&
				this.stateStore?.getSettingsSnapshot(this.clientId)?.questionnaireEnabled === false
			)
				continue;
			out.push({
				name: tool.name,
				description: tool.description ?? tool.label ?? tool.name,
				inputSchema: (tool.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
				execute: async (args, signal) => {
					try {
						const res = (await tool.execute(
							`mcp_${Date.now()}`,
							args as never,
							signal,
							undefined as any,
							bridgeToolContext(cwd),
						)) as { content?: Array<{ type: string; text?: string }> };
						const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
						return { output: text };
					} catch (err: unknown) {
						return { error: err instanceof Error ? err.message : String(err) };
					}
				},
			});
		}
		return out;
	}

	getTerminalTools(): ToolDefinition[] {
		return makePersistentTerminalTools(this.terminals, this.cwd, () => this.lang as ServerLang);
	}

	async execTerminalTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ output: string; details?: unknown }> {
		const tools = this.getTerminalTools();
		const tool = tools.find((t) => t.name === name);
		if (!tool) {
			throw new Error(`Terminal tool "${name}" not found`);
		}
		const res = (await tool.execute(
			`call_${Date.now()}`,
			args as never,
			signal as any,
			undefined as any,
			bridgeToolContext(this.cwd),
		)) as { content?: Array<{ type: string; text?: string }>; details?: unknown };
		const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
		return { output: text, details: res.details };
	}

	private emitPlanUpdate(conversationId: string, plan: PlanState | null): void {
		this.send({ type: "plan_updated", conversationId, plan });
		if (conversationId === this.activeConvId) {
			this.flushSnapshot();
		}
	}

	private hasPlanContent(plan: PlanState): boolean {
		return plan.steps.length > 0 || Boolean(plan.markdown);
	}

	updatePlan(steps: PlanStep[], activeStepId?: string | null, conversationId?: string): void {
		const targetId = conversationId || this.activeConvId;
		if (!targetId) return;
		const plan = this.planStore.setPlan(targetId, steps, activeStepId, targetId);
		this.emitPlanUpdate(targetId, this.hasPlanContent(plan) ? plan : null);
	}

	updatePlanMarkdown(markdown: string | null, conversationId?: string): void {
		const targetId = conversationId || this.activeConvId;
		if (!targetId) return;
		const plan = this.planStore.setMarkdown(targetId, markdown, targetId);
		this.emitPlanUpdate(targetId, this.hasPlanContent(plan) ? plan : null);
	}

	updatePlanStep(stepId: string, patch: Partial<PlanStep>, conversationId?: string): void {
		const targetId = conversationId || this.activeConvId;
		if (!targetId) return;
		const plan = this.planStore.updateStep(targetId, stepId, patch, targetId);
		if (plan) this.emitPlanUpdate(targetId, plan);
	}

	deletePlanStep(stepId: string, conversationId?: string): void {
		const targetId = conversationId || this.activeConvId;
		if (!targetId) return;
		const plan = this.planStore.deleteStep(targetId, stepId, targetId);
		if (plan) this.emitPlanUpdate(targetId, this.hasPlanContent(plan) ? plan : null);
	}

	addPlanStep(step: PlanStep, afterStepId?: string, conversationId?: string): void {
		const targetId = conversationId || this.activeConvId;
		if (!targetId) return;
		const plan = this.planStore.addStep(targetId, step, afterStepId, targetId);
		if (plan) this.emitPlanUpdate(targetId, plan);
	}

	getToolInfo(name: string): void {
		if (name === CONVERSATION_TOOL_NAME) {
			const tools = makeSubagentTools(this.subagentHost);
			const target = tools.find((t) => t.name === name) ?? tools[0];
			if (target) {
				this.send({
					type: "tool_info",
					name: target.name,
					found: true,
					description: target.description,
					promptSnippet: (target as any).promptSnippet,
					parameters: target.parameters as Record<string, unknown>,
				});
				return;
			}
		}

		if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
			const tools = this.getTerminalTools();
			const target = tools.find((t) => t.name === name);
			if (target) {
				this.send({
					type: "tool_info",
					name: target.name,
					found: true,
					label: (target as any).label,
					description: target.description,
					promptSnippet: (target as any).promptSnippet,
					promptGuidelines: (target as any).promptGuidelines,
					parameters: target.parameters as Record<string, unknown>,
				});
				return;
			}
		}

		this.send({ type: "tool_info", ...unsupportedToolInfo(name) });
	}

	getToolPrompt(name: string): void {
		let targetTool: ToolDefinition | undefined;
		if (name === CONVERSATION_TOOL_NAME) {
			const tools = makeSubagentTools(this.subagentHost);
			targetTool = tools.find((t) => t.name === name) ?? tools[0];
		} else if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
			const tools = this.getTerminalTools();
			targetTool = tools.find((t) => t.name === name);
		}

		if (targetTool) {
			this.send({
				type: "tool_prompt",
				name,
				found: true,
				defaultDescription: targetTool.description,
				defaultPromptSnippet: (targetTool as any).promptSnippet,
				defaultPromptGuidelines: (targetTool as any).promptGuidelines,
			});
			return;
		}

		this.send({
			type: "tool_prompt",
			name,
			found: false,
			unsupported: true,
		});
	}

	getCompactedMessages(compactionMessageId: string, conversationId?: string): void {
		const conv = conversationId ? this.conversations.get(conversationId) : this.activeConv;
		const msg = conv?.messages.find((m) => m.id === compactionMessageId);
		const compacted = (msg?.details as { compactedMessages?: UiMessage[] } | undefined)?.compactedMessages ?? [];
		this.send({
			type: "compacted_messages_result",
			compactionMessageId,
			conversationId: conv?.id ?? this.activeConvId,
			messages: compacted,
		});
	}

	async createSandbox(_opts: { name?: string; sourcePath?: string; ephemeral?: boolean }): Promise<void> {
		try {
			throw new Error(
				`引擎 ${this.engine} 不支持受管沙盒执行，请使用 pi。 Engine "${this.engine}" does not support managed sandbox execution; use pi.`,
			);
		} catch (err) {
			this.emitNotice(
				"error",
				`创建沙盒失败：${(err as Error).message}`,
				`Failed to create sandbox: ${(err as Error).message}`,
			);
		}
	}

	async resetSandbox(path?: string): Promise<void> {
		const target = path?.trim() || this.cwd;
		try {
			const { sandbox, copiedFiles } = await this.sandboxes.withLifecycle(target, async (_info, lifecycle) =>
				lifecycle.reset(),
			);
			this.flushSnapshot();
			this.emitNotice(
				"info",
				sandbox.sourcePath
					? `🔄 已重置沙盒「${sandbox.name}」（重新从源项目同步 ${copiedFiles} 个文件）`
					: `🔄 已清空并重置沙盒「${sandbox.name}」`,
				sandbox.sourcePath
					? `🔄 Reset sandbox "${sandbox.name}" (re-synced ${copiedFiles} files from source)`
					: `🔄 Cleared and reset sandbox "${sandbox.name}"`,
			);
		} catch (err) {
			this.emitNotice(
				"error",
				`重置沙盒失败：${(err as Error).message}`,
				`Failed to reset sandbox: ${(err as Error).message}`,
			);
		}
	}

	async persistSandbox(path?: string): Promise<void> {
		const target = path?.trim() || this.cwd;
		try {
			const sandbox = await this.sandboxes.persist(target);
			this.flushSnapshot();
			this.emitNotice(
				"info",
				`📌 沙盒「${sandbox.name}」已转为永久保留`,
				`📌 Sandbox "${sandbox.name}" is now saved permanently`,
			);
		} catch (err) {
			this.emitNotice(
				"error",
				`转换永久沙盒失败：${(err as Error).message}`,
				`Failed to persist sandbox: ${(err as Error).message}`,
			);
		}
	}

	async promoteSandbox(targetPath: string, path?: string, switchToTarget = true): Promise<void> {
		const sbxTarget = path?.trim() || this.cwd;
		try {
			const { sandbox, targetPath: resolvedTarget, copiedFiles } = await this.sandboxes.promote(sbxTarget, targetPath);
			if (switchToTarget) {
				await this.setCwd(resolvedTarget);
			}
			this.emitNotice(
				"info",
				`📤 已将沙盒「${sandbox.name}」导出为正式项目：${resolvedTarget}（共 ${copiedFiles} 个文件）`,
				`📤 Exported sandbox "${sandbox.name}" to formal project: ${resolvedTarget} (${copiedFiles} files)`,
			);
		} catch (err) {
			this.emitNotice(
				"error",
				`导出沙盒失败：${(err as Error).message}`,
				`Failed to export sandbox: ${(err as Error).message}`,
			);
		}
	}

	async diffSandbox(path?: string, requestId?: string): Promise<void> {
		const target = path?.trim() || this.cwd;
		try {
			const res = await this.sandboxes.diffWithSource(target);
			this.send({
				type: "sandbox_diff",
				diff: {
					requestId,
					expectedRevision: res.expectedRevision,
					sandboxId: res.sandbox.id,
					path: res.sandbox.path,
					sourcePath: res.sourcePath,
					added: res.added,
					modified: res.modified,
					deleted: res.deleted,
					unchangedCount: res.unchangedCount,
				},
			});
		} catch (err) {
			this.send({
				type: "sandbox_diff",
				diff: {
					requestId,
					sandboxId: "",
					path: target,
					added: [],
					modified: [],
					deleted: [],
					unchangedCount: 0,
					error: (err as Error).message,
				},
			});
		}
	}

	async applySandboxToSource(path: string | undefined, expectedRevision: string): Promise<void> {
		const target = path?.trim() || this.cwd;
		try {
			const { sandbox, sourcePath, copiedFiles, deletedFiles } = await this.sandboxes.withLifecycle(
				target,
				async (_info, lifecycle) => lifecycle.applyToSource(expectedRevision),
			);
			const delSuffixZh = deletedFiles ? `，清理 ${deletedFiles} 个已删除文件` : "";
			const delSuffixEn = deletedFiles ? `, pruned ${deletedFiles} deleted files` : "";
			this.emitNotice(
				"info",
				`✅ 已将沙盒「${sandbox.name}」中的改动同步回源项目：${sourcePath}（同步 ${copiedFiles} 个文件${delSuffixZh}）`,
				`✅ Applied changes from sandbox "${sandbox.name}" back to source project: ${sourcePath} (${copiedFiles} files synced${delSuffixEn})`,
			);
		} catch (err) {
			this.emitNotice(
				"error",
				`写回源项目失败：${(err as Error).message}`,
				`Failed to apply sandbox changes to source: ${(err as Error).message}`,
			);
		}
	}

	async destroySandbox(path: string): Promise<void> {
		const target = path?.trim() || this.cwd;
		try {
			const sbx = await this.sandboxes.withLifecycle(target, async (sbx, lifecycle) => {
				if (this.cwd === sbx.path || this.cwd.startsWith(sbx.path + "/")) {
					const fallback = sbx.sourcePath && existsSync(sbx.sourcePath) ? sbx.sourcePath : homedir();
					await this.setCwd(fallback);
				}
				await lifecycle.destroy();
				return sbx;
			});
			this.emitNotice("info", `🗑️ 已销毁沙盒「${sbx.name}」`, `🗑️ Destroyed sandbox "${sbx.name}"`);
		} catch (err) {
			this.emitNotice(
				"error",
				`销毁沙盒失败：${(err as Error).message}`,
				`Failed to destroy sandbox: ${(err as Error).message}`,
			);
		}
	}

	async switchWorktree(targetPath: string): Promise<void> {
		await this.setCwd(targetPath);
	}

	async removeWorktree(targetPath: string, force = false): Promise<void> {
		try {
			await removeWorktree(this.cwd, targetPath, force, () => this.getLang() as any);
			await this.refreshWorktreeInfo();
			this.emitNotice("info", `🗑️ 已移除 Git 工作树：${targetPath}`, `🗑️ Removed Git worktree: ${targetPath}`);
		} catch (err) {
			this.emitNotice(
				"error",
				`移除工作树失败：${(err as Error).message}`,
				`Failed to remove worktree: ${(err as Error).message}`,
			);
		}
	}

	async completePath(path: string): Promise<void> {
		await this.files.completePath(path);
	}

	async makeDir(path: string, setAsCwd = false): Promise<void> {
		const created = await this.files.makeDir(path);
		if (created && setAsCwd) await this.setCwd(created);
	}

	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		this.send({ type: "notice", level, text, textEn });
	}

	getLang(): string {
		return this.lang;
	}

	async setLocale(locale: string): Promise<void> {
		this.lang = locale;
	}

	activeConversations(): number {
		return this.activeTurns.size;
	}

	pendingMessages(): number {
		return 0;
	}

	async pushSlashCommands(): Promise<void> {
		await this.slash.push();
	}

	async listAvailableModelsForSlash(): Promise<Array<{ id: string; name: string; provider?: string }>> {
		const out: Array<{ id: string; name: string; provider?: string }> = [];
		for (const m of this.modelsMap.values()) {
			if (!out.some((x) => x.id === m.id)) {
				out.push({ id: m.id, name: m.name, provider: m.provider });
			}
		}
		if (this.driver.listModels) {
			try {
				const driverModels = await this.driver.listModels();
				for (const dm of driverModels) {
					if (!out.some((x) => x.id === dm.id)) {
						out.push({ id: dm.id, name: dm.name, provider: this.driver.id });
					}
				}
			} catch {}
		}
		return out;
	}

	async collectUniversalSkills(cwd = this.cwd): Promise<DiscoveredSkill[]> {
		const disk = discoverDiskSkills({ cwd, agentDir: this.agentDir });
		const out = [...disk];
		if (this.driver.getSkills) {
			try {
				const extra = await this.driver.getSkills();
				for (const es of extra) {
					if (!out.some((s) => s.name === es.name)) {
						out.push({
							name: es.name,
							description: es.description,
							filePath: es.filePath || "",
							dirPath: cwd,
						});
					}
				}
			} catch {}
		}
		this.skillsCache = out;
		return out;
	}

	async compactActiveConversation(instructions?: string): Promise<void> {
		// Compaction must happen inside the engine's own context; trimming UI messages would only hide
		// history while the CLI session keeps the full context.
		if (this.driver.handlesNativeSlashCommand?.("compact")) {
			await this.prompt(`/compact ${instructions ?? ""}`.trim());
			return;
		}
		this.emitNotice(
			"info",
			`${this.driver.name} 引擎不支持手动压缩，上下文由 CLI 自动管理`,
			`${this.driver.name} does not support manual compaction; the CLI manages its context automatically`,
		);
	}

	async reloadSessionResources(): Promise<void> {
		await this.collectUniversalSkills();
		if (this.modelAdmin) {
			await this.listModels();
		}
		await this.pushSlashCommands();
	}

	async listCommands(): Promise<void> {
		this.send({ type: "commands", commands: [], path: "" });
	}

	async saveCommands(_commands: CommandDef[]): Promise<void> {}

	refreshSettings(): void {
		this.pushSettings();
	}

	pushSettings(): void {
		const s = this.stateStore?.getSettings(this.clientId);
		const isKeelNative = this.engine === "keel";
		if (isKeelNative && s) {
			this.driver.applySettingsSnapshot?.(s as unknown as Record<string, unknown>);
		}
		const mcpInv = isKeelNative ? currentCorePluginsHandle()?.listMcpServers(this.cwd) : undefined;
		const bridgeConfig = resolveToolBridgeConfig(s, this.engine);
		const bridgeTransport: ToolBridgeTransport =
			this.engine === "durable" || isKeelNative
				? "in-process"
				: this.driver.capabilities.mcpTransport === "http"
					? "http-mcp"
					: "none";
		const settings: UiSettingsState = {
			...normalizeQuickAskSettings(s ?? {}),
			...normalizeComposerCompleteSettings(s ?? {}),
			...normalizeBotDraftSettings(s ?? {}),
			steeringMode: s?.steeringMode ?? "all",
			followUpMode: s?.followUpMode ?? "all",
			promptMode: s?.promptMode ?? "append",
			customSystemPrompt: s?.customSystemPrompt ?? "",
			disabledSkills: s?.disabledSkills ?? [],
			disabledExtensions: s?.disabledExtensions ?? [],
			disabledAgentTools: isKeelNative ? [...(s?.disabledAgentTools ?? [])] : [...bridgeConfig.disabledHostTools],
			toolOnDemandTools: isKeelNative ? [...(s?.toolOnDemandTools ?? [])] : [],
			disabledPluginTools: isKeelNative ? [...(s?.disabledPluginTools ?? [])] : [...bridgeConfig.disabledPluginTools],
			nativeCliInheritModel: { ...s?.nativeCliInheritModel },
			terminalToolsEnabled: s?.terminalToolsEnabled ?? true,
			terminalBash: s?.terminalBash ?? true,
			terminalBashIdleMs: s?.terminalBashIdleMs ?? 3000,
			terminalBashMaxForegroundMs: s?.terminalBashMaxForegroundMs ?? 15000,
			toolWatchdogTimeoutMs: s?.toolWatchdogTimeoutMs ?? 1200000,
			readDirEnabled: true,
			bgAutoCleanupMin: s?.bgAutoCleanupMin ?? 0,
			toolLazyLoading: isKeelNative ? Boolean(s?.toolLazyLoading) : false,
			internalMcpEnabled: bridgeConfig.enabled,
			codemodeMode: isKeelNative ? (s?.codemodeMode ?? "on") : "on",
			codemodeInlineBudget: isKeelNative ? (s?.codemodeInlineBudget ?? 3000) : 3000,
			retryMaxAttempts: isKeelNative ? (s?.retryMaxAttempts ?? 0) : 0,
			softCapTokens: isKeelNative ? (s?.softCapTokens ?? 0) : 0,
			softCapByModel: isKeelNative ? { ...(s?.softCapByModel ?? {}) } : {},
			autoCompactionInstructions: isKeelNative ? (s?.autoCompactionInstructions ?? "") : "",
			questionnaireEnabled: s?.questionnaireEnabled ?? true,
			questionPresentation: s?.questionPresentation ?? "queue",
			questionTimeoutSeconds: s?.questionTimeoutSeconds ?? 0,
			toolApprovalEnabled: isKeelNative ? (s?.toolApprovalEnabled ?? true) : true,
			approvalPolicy: { allowAll: false, categories: [] },
			approvalRules: [],
			goalModeEnabled: isKeelNative ? Boolean(s?.goalModeEnabled) : false,
			parallelReminderEnabled: isKeelNative ? Boolean(s?.parallelReminderEnabled) : false,
			thinkingWrap: s?.thinkingWrap ?? false,
			toolsWrap: s?.toolsWrap ?? false,
			toolImagesEnabled: s?.toolImagesEnabled ?? true,
			keepRecentMessages: s?.keepRecentMessages ?? 0,
			showForkedParentSessions: isKeelNative ? (s?.showForkedParentSessions ?? true) : true,
			retainFinishedConversations: isKeelNative ? Boolean(s?.retainFinishedConversations) : false,
			openRecentSessionOnProjectSwitch: isKeelNative ? (s?.openRecentSessionOnProjectSwitch ?? true) : true,
			skillsFullText: isKeelNative ? [...(s?.skillsFullText ?? [])] : [],
			skillsCatalogMaxDesc: isKeelNative ? (s?.skillsCatalogMaxDesc ?? 250) : 250,
			skillsCatalogShowLocation: isKeelNative ? Boolean(s?.skillsCatalogShowLocation) : false,
			skillsCatalogBudget: isKeelNative ? (s?.skillsCatalogBudget ?? 20000) : 20000,
			skillsMaxFileBytes: isKeelNative ? (s?.skillsMaxFileBytes ?? 8192) : 8192,
			skillsFullTextMaxBytes: isKeelNative ? (s?.skillsFullTextMaxBytes ?? 32768) : 32768,
			chatUploadMaxMb: s?.chatUploadMaxMb ?? 20,
			workspaceUploadMaxMb: s?.workspaceUploadMaxMb ?? 100,
			folderUploadMaxMb: s?.folderUploadMaxMb ?? 32,
			visionBridgeEnabled: isKeelNative ? Boolean(s?.visionBridgeEnabled) : false,
			visionBridgeModel: isKeelNative ? (s?.visionBridgeModel ?? null) : null,
			visionBridgePromptMode: isKeelNative && s?.visionBridgePromptMode === "replace" ? "replace" : "append",
			visionBridgePrompt: isKeelNative ? (s?.visionBridgePrompt ?? "") : "",
			scmCommitMsgPromptMode: s?.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
			scmCommitMsgPrompt: s?.scmCommitMsgPrompt ?? "",
			planModePromptMode: isKeelNative && s?.planModePromptMode === "replace" ? "replace" : "append",
			planModePrompt: isKeelNative ? (s?.planModePrompt ?? "") : "",
			planModeDefaultPrompt: "",
			botDraftDefaultPrompt: "",
			reviewPrompt: isKeelNative ? (s?.reviewPrompt ?? "") : "",
			reviewDisabledSkills: isKeelNative ? [...(s?.reviewDisabledSkills ?? [])] : [],
			...(mcpInv ? { mcpServers: mcpInv.servers } : {}),
			disabledPlugins: s?.disabledPlugins ?? [],
			uiLayout: normalizeUiLayout(s?.uiLayout),
			promptTemplate: s?.promptTemplate || (isKeelNative ? DEFAULT_PROMPT_TEMPLATE : ""),
			promptOverrides: s?.promptOverrides ?? {},
			promptDisabled:
				s?.promptDisabled !== undefined ? [...s.promptDisabled] : isKeelNative ? [...DEFAULT_PROMPT_DISABLED] : [],
			toolPromptOverrides: s?.toolPromptOverrides ?? {},
			toolBridge: {
				engine: this.engine,
				...bridgeConfig,
				tools: toolBridgeInventory(this.toolBridgeCandidates()),
				supported: bridgeTransport !== "none" && Boolean(this.internalMcpUrl),
				transport: bridgeTransport,
			},
			...(() => {
				const preview = this.driver.getPromptPreview?.();
				return {
					effectiveSystemPrompt: preview?.effectiveSystemPrompt ?? "",
					promptSourceDefaults: preview?.promptSourceDefaults ?? {},
					toolsSchema: preview?.toolsSchema ?? "",
				};
			})(),
			visionBridgeDefaultPrompt: "",
			scmCommitMsgDefaultPrompt: "",
			visionModels: [],
			skills: this.skillsCache.map((sk) => ({
				name: sk.name,
				description: sk.description,
				enabled: !(s?.disabledSkills ?? []).includes(sk.name),
			})),
			reviewSkills: [],
			extensions: [],
			presets: (this.stateStore?.getPresets(this.clientId) ?? []).map(settingsPresetToUi),
			disabledMarkers: [...this.markerSvc.current.disabledMarkers],
			markers: this.markerSvc.listForUi(),
			subagentTemplates: this.subagentTemplates.list(),
			subagentDefaultTemplates: DEFAULT_TEMPLATES.map((t) => t.name),
			subagentDefaultModel: s?.subagentDefaultModel ?? null,
			subagentModels: this.collectSubagentModels(),
			quickPhrases: s?.quickPhrases ?? [],
			quickPhrasesEnabled: s?.quickPhrasesEnabled ?? true,
			minimalNewChat: s?.minimalNewChat ?? false,
			preserveDraftAcrossConversations: s?.preserveDraftAcrossConversations ?? false,
			quickPhrasesSeeded: this.stateStore?.getQuickPhrasesSeeded() ?? true,
		};
		this.send({ type: "settings_state", settings });
	}

	private collectSubagentModels(): UiVisionBridgeModel[] {
		const seen = new Set<string>();
		const out: UiVisionBridgeModel[] = [];
		for (const m of this.modelsMap.values()) {
			const key = `${m.provider}/${m.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({
				provider: m.provider,
				id: m.id,
				label: `${m.name ?? m.id} (${m.provider})`,
			});
		}
		return out.sort((a, b) =>
			a.provider === b.provider ? a.label.localeCompare(b.label) : a.provider.localeCompare(b.provider),
		);
	}

	async setSettings(partial: Record<string, unknown>): Promise<void> {
		if (Array.isArray(partial.disabledMarkers)) {
			this.markerSvc.setDisabledMarkers(partial.disabledMarkers.filter((x): x is string => typeof x === "string"));
		}
		if (this.stateStore) {
			const commitPartial: Record<string, unknown> = { ...partial };
			const rawBridgePatch = partial.toolBridge;
			if (rawBridgePatch !== undefined) {
				if (!rawBridgePatch || typeof rawBridgePatch !== "object" || Array.isArray(rawBridgePatch)) {
					throw new Error("Invalid tool bridge settings");
				}
				if ((rawBridgePatch as { engine?: unknown }).engine !== this.engine) {
					throw new Error("Tool bridge engine mismatch");
				}
			}
			const bridgePatch = rawBridgePatch as { engine?: unknown } | undefined;
			if (bridgePatch === undefined && this.engine !== "keel") {
				const hasLegacyBridgePatch =
					partial.internalMcpEnabled !== undefined ||
					partial.disabledAgentTools !== undefined ||
					partial.disabledPluginTools !== undefined;
				if (hasLegacyBridgePatch) {
					commitPartial.toolBridge = {
						engine: this.engine,
						...(partial.internalMcpEnabled !== undefined ? { enabled: partial.internalMcpEnabled } : {}),
						...(partial.disabledAgentTools !== undefined ? { disabledHostTools: partial.disabledAgentTools } : {}),
						...(partial.disabledPluginTools !== undefined ? { disabledPluginTools: partial.disabledPluginTools } : {}),
					};
					delete commitPartial.internalMcpEnabled;
					delete commitPartial.disabledAgentTools;
					delete commitPartial.disabledPluginTools;
				}
			}
			commitSettingsPatch(this.stateStore, this.clientId, commitPartial as SettingsCommitInput, {
				engine: this.engine,
			});
		}
		if (partial.questionnaireEnabled === false) {
			for (const item of this.askWaiter.list()) {
				this.askWaiter.cancelConversation(item.conversationId, "Questionnaire disabled");
			}
		}
		this.pushSettings();
	}

	async reloadExtensions(): Promise<void> {}

	async checkUpdate(): Promise<void> {
		return this.updater.checkUpdate();
	}

	async checkUpdatesAll(force = false): Promise<void> {
		return this.updater.checkUpdatesAll(force);
	}

	async checkPluginUpdates(manual = false): Promise<void> {
		return this.updater.checkPluginUpdates(manual);
	}

	resolveDialog(id: number, value: string | boolean | null): void {
		this.webUi.resolveDialog(id, value);
	}

	handleTuiOverlayInput(id: number, data: string): void {
		this.webUi.handleTuiOverlayInput(id, data);
	}

	handleTuiOverlayResize(id: number, cols: number, rows: number): void {
		this.webUi.handleTuiOverlayResize(id, cols, rows);
	}

	handleTuiOverlayCancel(id: number): void {
		this.webUi.handleTuiOverlayCancel(id);
	}

	installPiAgent(): Promise<void> {
		return Promise.resolve();
	}

	setProviderApiKey(provider: string, apiKey: string): Promise<void> {
		return this.modelAdmin.setProviderApiKey(provider, apiKey);
	}

	clearProviderApiKey(provider: string): Promise<void> {
		return this.modelAdmin.clearProviderApiKey(provider);
	}

	startProviderOAuth(provider: string): void {
		this.modelAdmin.startProviderOAuth(provider);
	}

	replyProviderOAuth(flowId: string, promptId: string, value: string): void {
		this.modelAdmin.replyProviderOAuth(flowId, promptId, value);
	}

	cancelProviderOAuth(flowId: string): void {
		this.modelAdmin.cancelProviderOAuth(flowId);
	}

	listProviderOAuthFlows(): void {
		this.modelAdmin.listProviderOAuthFlows();
	}

	logoutProviderOAuth(provider: string): Promise<void> {
		return this.modelAdmin.logoutProviderOAuth(provider);
	}

	listModelsConfig(): Promise<void> {
		return this.modelAdmin.listModelsConfig();
	}

	reloadModelsConfig(): Promise<void> {
		return this.modelAdmin.reloadModelsConfig();
	}

	saveModelConfig(providerId: string, config: unknown): Promise<void> {
		return this.modelAdmin.saveModelConfig(providerId, config as any);
	}

	deleteModelConfig(providerId: string): Promise<void> {
		return this.modelAdmin.deleteModelConfig(providerId);
	}

	listProviders(): Promise<void> {
		return this.modelAdmin.listProviders();
	}

	listProviderKeys(): void {
		this.modelAdmin.listProviderKeys();
	}

	addProviderKey(provider: string, apiKey: string, name?: string): Promise<void> {
		return this.modelAdmin.addProviderKey(provider, apiKey, name);
	}

	async activateProviderKey(provider: string, keyName: string): Promise<void> {
		await this.modelAdmin.activateProviderKey(provider, keyName);
	}

	removeProviderKey(provider: string, keyName: string): Promise<void> {
		return this.modelAdmin.removeProviderKey(provider, keyName);
	}

	fetchModelsList(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.fetchModelsList(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	testModelConnection(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.testConnection(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	refreshProviderModels(providerId: string, reqId: number): Promise<void> {
		return this.modelAdmin.refreshProviderModels(providerId, reqId, () => this.getLang());
	}

	refreshBuiltinModels(reqId: number): Promise<void> {
		return this.modelAdmin.refreshBuiltinModels(reqId);
	}

	appendBuiltinModel(providerId: string, model: UiModelConfigEntry, reqId: number): Promise<void> {
		return this.modelAdmin.appendBuiltinModel(providerId, model, reqId);
	}

	cloneProvider(provider: string, reqId: number): Promise<void> {
		return this.modelAdmin.cloneProvider(provider, reqId);
	}

	enrichModels(reqId: number, ids: string[], hints?: Record<string, string>): Promise<void> {
		return this.modelAdmin.enrichModels(reqId, ids, hints);
	}

	abortEnrichModels(reqId?: number): void {
		this.modelAdmin.abortEnrichModels(reqId);
	}

	setGoal(): Promise<void> {
		this.emitNotice("warning", "通用 Agent 模式暂不支持目标模式", "Goal mode not supported in universal agent");
		return Promise.resolve();
	}

	clearGoal(): Promise<void> {
		return Promise.resolve();
	}

	startGoalWizard(): Promise<void> {
		return Promise.resolve();
	}

	setGoalPrefs(): Promise<void> {
		return Promise.resolve();
	}

	async savePreset(name: string): Promise<void> {
		if (!this.stateStore) return;
		const s = this.stateStore.getSettings(this.clientId);
		const currentPresets = this.stateStore.getPresets(this.clientId);
		const filtered = currentPresets.filter((p) => p.name !== name);
		filtered.push({
			name,
			promptMode: s.promptMode,
			customSystemPrompt: s.customSystemPrompt,
			promptTemplate: s.promptTemplate,
			promptOverrides: s.promptOverrides ? { ...s.promptOverrides } : {},
			promptDisabled: [...(s.promptDisabled ?? [])],
			disabledSkills: [...(s?.disabledSkills ?? [])],
			disabledExtensions: [...(s?.disabledExtensions ?? [])],
			reviewPrompt: s.reviewPrompt ?? "",
			reviewDisabledSkills: [...(s?.reviewDisabledSkills ?? [])],
			retryMaxAttempts: s.retryMaxAttempts,
			softCapTokens: s.softCapTokens,
			softCapByModel: s.softCapByModel,
			autoCompactionInstructions: s.autoCompactionInstructions ?? "",
		});
		this.stateStore.savePresets(this.clientId, filtered);
		this.pushSettings();
		this.emitNotice("info", `已保存设置预设「${name}」`, `Settings preset "${name}" saved`);
	}

	async applyPreset(name: string): Promise<void> {
		if (!this.stateStore) return;
		const currentPresets = this.stateStore.getPresets(this.clientId);
		const found = currentPresets.find((p) => p.name === name);
		if (!found) {
			this.emitNotice("error", `未找到名为「${name}」的设置预设`, `Settings preset "${name}" not found`);
			return;
		}
		const { settings } = sanitizePresetSettings(found);
		this.stateStore.saveSettings(this.clientId, settings);
		this.pushSettings();
		this.emitNotice("info", `已应用设置预设「${name}」`, `Settings preset "${name}" applied`);
	}

	async deletePreset(name: string): Promise<void> {
		if (!this.stateStore) return;
		const currentPresets = this.stateStore.getPresets(this.clientId);
		const filtered = currentPresets.filter((p) => p.name !== name);
		this.stateStore.savePresets(this.clientId, filtered);
		this.pushSettings();
		this.emitNotice("info", `已删除设置预设「${name}」`, `Settings preset "${name}" deleted`);
	}

	async scmGenCommitMessage(reqId: number): Promise<void> {
		const reply = (ok: boolean, extra: { text?: string; error?: string }) => {
			this.send({ type: "scm_data", reqId, kind: "commitmsg", ok, ...extra });
		};
		try {
			const settings = this.stateStore?.getSettingsSnapshot(this.clientId);
			const result = await generateScmCommitMessageWithInference({
				cwd: this.cwd,
				lang: this.getLang() as ServerLang,
				promptMode: settings?.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
				customPrompt: settings?.scmCommitMsgPrompt ?? "",
				infer: async (input, systemPrompt, signal) => {
					// 独立驱动实例：不借用当前对话会话，也不把「生成提交信息」塞进用户转录。
					const driver = this.driverFactory?.(this.cwd) ?? this.driver;
					const ownsDriver = driver !== this.driver;
					let text = "";
					let finish!: () => void;
					let fail!: (error: unknown) => void;
					const completed = new Promise<void>((resolve, reject) => {
						finish = resolve;
						fail = reject;
					});
					const sink: AgentEventSink = {
						onThinkingDelta: () => {},
						onTextDelta: (delta) => {
							text += delta;
						},
						onToolStart: () => {},
						onToolEnd: () => {},
						onTurnComplete: () => finish(),
						onError: (error) => fail(error),
					};
					const onAbort = () => {
						void driver.abort().catch(() => {});
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					try {
						if (signal?.aborted) onAbort();
						await driver.createSession();
						if (this.currentModel && this.currentModel !== "default") await driver.setModel?.(this.currentModel);
						const request = systemPrompt ? `${systemPrompt}\n\n${input}` : input;
						await Promise.all([driver.sendPrompt(request, undefined, sink), completed]);
						return text;
					} finally {
						signal?.removeEventListener("abort", onAbort);
						if (ownsDriver) driver.dispose();
					}
				},
			});
			if (result.ok) reply(true, { text: result.text });
			else reply(false, { error: result.error });
		} catch (error: unknown) {
			reply(false, { error: error instanceof Error ? error.message : String(error) });
		}
	}

	private sharePort(): PresetSharePort {
		return {
			lang: () => this.getLang() as any,
			appVersion: () => getAppVersion(),
			presets: () => this.stateStore?.getPresets(this.clientId) ?? [],
			currentSettings: () => (this.stateStore?.getSettings(this.clientId) as any) ?? {},
			upsertPreset: (preset) => {
				const presets = this.stateStore?.getPresets(this.clientId) ?? [];
				const filtered = presets.filter((p) => p.name !== preset.name);
				filtered.push(preset);
				this.stateStore?.savePresets(this.clientId, filtered);
			},
			applyPreset: async (name) => this.applyPreset(name),
			pushSettings: () => this.pushSettings(),
			emit: (msg) => this.send(msg),
		};
	}

	async exportPreset(msg: Extract<ClientMessage, { type: "preset_export" }>): Promise<void> {
		exportPresetVia(this.sharePort(), msg);
	}

	async importPreset(msg: Extract<ClientMessage, { type: "preset_import" }>): Promise<void> {
		await importPresetVia(this.sharePort(), msg);
	}

	async importPresetFromUrl(msg: Extract<ClientMessage, { type: "preset_import_url" }>): Promise<void> {
		await importPresetFromUrlVia(this.sharePort(), msg);
	}

	async pushPresetCatalog(msg: Extract<ClientMessage, { type: "preset_catalog" }>): Promise<void> {
		await pushPresetCatalogVia(this.sharePort(), msg);
	}

	async sharePreset(msg: Extract<ClientMessage, { type: "preset_share" }>): Promise<void> {
		await sharePresetVia(this.sharePort(), msg);
	}

	async saveSubagentTemplate(template: Parameters<SubagentTemplatesStore["upsert"]>[0]): Promise<void> {
		const err = this.subagentTemplates.upsert(template);
		if (err) {
			this.emitNotice("error", `子代理模板保存失败：${err}`, `Failed to save subagent template: ${err}`);
			return;
		}
		this.pushSettings();
		const n = (template as { name?: string })?.name?.trim() ?? "";
		this.emitNotice("info", `子代理模板已保存：${n}`, `Subagent template saved: ${n}`);
	}

	async deleteSubagentTemplate(name: string): Promise<void> {
		this.subagentTemplates.remove(name);
		this.pushSettings();
		this.emitNotice("info", `子代理模板已删除：${name}`, `Subagent template deleted: ${name}`);
	}

	async installSkill(name: string, scope: "global" | "project", content: string): Promise<void> {
		const cleanName = name.trim();
		if (!cleanName || !/^[a-zA-Z0-9_-]+$/.test(cleanName)) {
			this.emitNotice(
				"error",
				"技能名称非法，仅允许包含英文字母、数字、下划线及中划线",
				"Invalid skill name: only letters, numbers, underscores and hyphens are allowed",
			);
			return;
		}

		const baseDir = scope === "global" ? join(this.agentDir, "skills") : join(this.cwd, ".pi", "skills");
		const targetDir = join(baseDir, cleanName);
		try {
			mkdirSync(targetDir, { recursive: true });
			writeFileSync(join(targetDir, "SKILL.md"), content.trim() + "\n", "utf8");

			await this.reloadSessionResources();
			this.pushSettings();
			this.emitNotice(
				"info",
				`技能「${cleanName}」已成功安装至${scope === "global" ? "全局" : "当前项目"}`,
				`Skill "${cleanName}" installed successfully to ${scope === "global" ? "global" : "project"}`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.emitNotice("error", `安装技能失败：${msg}`, `Failed to install skill: ${msg}`);
		}
	}

	async uninstallSkill(name: string, scope: "global" | "project"): Promise<void> {
		const cleanName = name.trim();
		const baseDir = scope === "global" ? join(this.agentDir, "skills") : join(this.cwd, ".pi", "skills");
		const targetDir = join(baseDir, cleanName);
		const singleFile = join(baseDir, `${cleanName}.md`);
		try {
			let deleted = false;
			if (existsSync(targetDir)) {
				rmSync(targetDir, { recursive: true, force: true });
				deleted = true;
			}
			if (existsSync(singleFile)) {
				rmSync(singleFile, { force: true });
				deleted = true;
			}

			if (!deleted) {
				this.emitNotice(
					"warning",
					`未找到技能「${cleanName}」的安装文件`,
					`Skill "${cleanName}" installation file not found`,
				);
				return;
			}

			await this.reloadSessionResources();
			this.pushSettings();
			this.emitNotice(
				"info",
				`技能「${cleanName}」已从${scope === "global" ? "全局" : "当前项目"}卸载`,
				`Skill "${cleanName}" uninstalled from ${scope === "global" ? "global" : "project"}`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.emitNotice("error", `卸载技能失败：${msg}`, `Failed to uninstall skill: ${msg}`);
		}
	}

	async fetchMcpMarket(source?: string, query?: string, page?: number, refresh?: boolean): Promise<void> {
		const res = await fetchRemoteMcpMarket({
			source,
			query,
			page,
			refresh,
			dataDir: this.dataDir,
		});
		this.send({
			type: "mcp_market_result",
			ok: res.ok,
			servers: res.servers,
			source: res.source,
			total: res.total,
			error: res.error,
		});
	}

	async fetchSkillMarket(repo?: string, refresh?: boolean): Promise<void> {
		const res = await fetchRemoteSkillMarket({
			repo,
			refresh,
			dataDir: this.dataDir,
		});
		this.send({
			type: "skill_market_result",
			ok: res.ok,
			skills: res.skills,
			repo: res.repo,
			error: res.error,
		});
	}

	async fetchSkillContent(repo: string, skillId: string): Promise<void> {
		const res = await fetchRemoteSkillContent({
			repo,
			skillId,
			dataDir: this.dataDir,
		});
		this.send({
			type: "skill_content_result",
			ok: res.ok,
			skillId: res.skillId,
			content: res.content,
			error: res.error,
		});
	}

	/**
	 * `acp-subagent-runtime.ts` 的端口：状态表直接给（同一张 Map），会变的读时求值——闭包捕获值
	 * 会在切工作区 / 换模型之后变成旧世界。只在第一次用到时装配一次。
	 */
	private acpHost(): AcpSubagentRuntimeHost {
		const cached = this.acpHostCache;
		if (cached) return cached;
		const host: AcpSubagentRuntimeHost = {
			conversations: this.conversations,
			acpReplay: this.acpReplay,
			getActiveConvId: () => this.activeConvId,
			setActiveConvId: (id) => {
				this.activeConvId = id;
			},
			cwd: () => this.cwd,
			lang: () => this.lang,
			currentModel: () => this.currentModel,
			isDisposed: () => this.disposed,
			defaultDriver: () => this.driver,
			conversationDriverOf: (convId) => this.conversationDrivers.get(convId),
			conversationDriver: (conv) => this.conversationDriver(conv),
			hasActiveTurn: (convId) => this.activeTurns.has(convId),
			emptyStats: () => this.emptyStats(),
			emitConversations: () => this.emitConversations(),
			flushSnapshot: () => this.flushSnapshot(),
			scheduleThrottledSnapshot: (forceFull) => this.scheduleThrottledSnapshot(forceFull),
			releaseUiBridge: (convId) => this.uiBridge.release(convId),
			notifySubagentWaitListeners: () => this.notifySubagentWaitListeners(),
		};
		this.acpHostCache = host;
		return host;
	}

	/**
	 * 让某条（可能来自存储的）对话成为当前对话——**所有会落到历史会话上的路径都走这里**。
	 *
	 * 原生子会话不落盘，从存储读回来的对话在内存里没有子行；重放必须在「它变成当前对话」这一处
	 * 排队，而不是在每个赋值 `activeConvId` 的调用点各补一次（漏一处就是「打开历史对话看不到子代理」）。
	 * 抖动的 250ms 顺带把「连点几条历史」合并成最后一条。
	 */
	private activateConversation(conv: UniversalConversation): void {
		this.conversations.set(conv.id, conv);
		this.activeConvId = conv.id;
		scheduleAcpReplay(this.acpHost(), conv.id);
	}

	/**
	 * 子代理完成通知的外投口（与 pi 引擎 `ClientRuntime.noteConversation` 同语义、同一个调用契约）：
	 * 回合在跑 → 排队等本轮收尾（**绝不 abort 用户正在看的那一轮**）；空闲 → 开新一轮。
	 * 投不进去（对话没了 / 只读 / 已释放）就抛错，让投递方记「未通知」而不是谎报已通知；
	 * 与 pi 的 `ClientRuntime.noteConversation` 一致：**等整轮**（通知簿记要等它真跑完）；
	 */
	async noteConversation(conversationId: string, text: string): Promise<void> {
		if (this.disposed) throw new Error("session is disposed");
		const conv = this.conversations.get(conversationId) ?? this.resolveConversationAcrossProjects(conversationId).conv;
		if (!conv) throw new Error(`conversation ${conversationId} is no longer available`);
		if (conv.subagentReadOnly) throw new Error(`conversation ${conversationId} is read-only`);
		if (this.switchingProject) throw new Error("workspace is switching");
		if (this.conversationAborts.has(conv.id)) throw new Error(`conversation ${conv.id} is stopping`);
		const turn = this.activeTurns.get(conv.id);
		if (turn) {
			turn.followUpQueue.push(createQueuedEntry(text));
			this.flushSnapshot();
			return;
		}
		await this.prompt(text, undefined, false, conv);
	}

	/**
	 * 定时任务唤醒（与 pi 的 `wakeConversation` 同口径：只说「已受理」）。
	 * 投递规则与 `noteConversation` **完全一致**（忙则排队、空闲起一轮、绝不 abort），差别只在等待语义：
	 * 一轮可能跑几分钟，调度执行器不能挂在整轮上。子代理完成通知仍走 `noteConversation`（与 pi 同语义）。
	 */
	async wakeConversation(conversationId: string, text: string): Promise<void> {
		const pending = this.noteConversation(conversationId, text);
		pending.catch(() => {});
		const rejection = await Promise.race([
			pending.then(
				() => null,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
		]);
		if (rejection) throw new Error(rejection);
	}

	/**
	 * 子代理收口 → 登记通知。开关、合并、熔断、提交点全在 `subagent-notices.ts`（单源），
	 * 本方法只做「能不能发」的白名单判断：被 stop 的不发，`notifyOnDone:false` 的不发。
	 */
	private notifySubagentSettled(conv: UniversalConversation, state: "done" | "failed", error?: string): void {
		const parentId = conv.subagentParentId;
		if (!parentId || conv.subagentCanceled) return;
		if (!shouldAutoNotify(conv.subagentNotifyOnDone)) return;
		this.subagentNotices.announce({
			parentId,
			isDisposed: () => this.disposed,
			item: {
				id: conv.id,
				type: conv.subagentType ?? "general",
				title: conv.title,
				state,
				output: this.extractSubagentOutput(conv),
				...(error ? { error } : {}),
			},
		});
	}

	private markSubagentNotified(runId: string): void {
		const conv = this.conversations.get(runId);
		if (!conv || conv.subagentNotifyAt) return;
		conv.subagentNotifyAt = Date.now();
		conv.subagentNotifyError = undefined;
		if (!conv.isEphemeral) this.store.queueWrite(conv.cwd ?? this.cwd, conv);
	}

	private markSubagentNotifyFailed(runId: string, reason: string): void {
		const conv = this.conversations.get(runId);
		if (!conv) return;
		conv.subagentNotifyError = reason;
		if (!conv.isEphemeral) this.store.queueWrite(conv.cwd ?? this.cwd, conv);
	}

	/** 位置参数入口（测试与内部直连调用用）：只把参数落成规格，判定与副作用全在 `spawnHostSubagent`。 */
	async spawnSubagent(
		prompt: string,
		type: string,
		cwd: string,
		templateName?: string,
		model?: string,
		parentId?: string,
		persist = false,
		title?: string,
		thinking?: string,
		notifyOnDone?: boolean | "manual",
	): Promise<{ convId: string }> {
		return this.spawnHostSubagent({
			prompt,
			type,
			cwd,
			templateName,
			model,
			parentId,
			persist,
			title,
			thinking,
			notifyOnDone,
		});
	}

	/**
	 * 宿主派发子代理的唯一实现（一份规格）。`extra`（受限子代理白名单）**接受但不强制**：那是 pi 宿主侧
	 * 工具门的输入，ACP 子会话的工具在引擎进程里。待定口径见 `docs/architecture-universal-cordis.md` §八。
	 */
	private async spawnHostSubagent(spec: UniversalSubagentSpawnSpec): Promise<{ convId: string }> {
		const { prompt, type, cwd, templateName, model, parentId, persist = false, title, notifyOnDone } = spec;
		if (this.switchingProject || this.disposed) throw new Error("Workspace is switching");
		assertEngineWorkspaceSupported(this.sandboxes, cwd, this.engine);
		spec.signal?.throwIfAborted();

		let template: SubagentTemplate | undefined;
		let effectivePrompt = prompt;
		if (templateName) {
			template = this.subagentTemplates.get(templateName);
			if (!template) {
				throw new Error(`Subagent template "${templateName}" not found`);
			}
			if (template.enabled === false) {
				throw new Error(`Subagent template "${templateName}" is disabled`);
			}
			const tplPrompt = pickTemplatePrompt(template, this.lang as ServerLang);
			if (tplPrompt?.trim()) {
				effectivePrompt = `${tplPrompt.trim()}\n\n${prompt}`;
			}
		}

		// 能不能派、要带什么档位：纯函数判定（`subagent-spawn-plan`），这里只负责抛。
		const plan = planSubagentSpawn({
			spec,
			lang: this.lang as ServerLang,
			engine: this.engine,
			template,
			liveCount: getLiveSubagentsCount(this.acpHost()),
			maxLive: Number(process.env.KEEL_MAX_SUBAGENTS) || 8,
		});
		if (!plan.ok) throw new Error(plan.error);

		const generation = this.projectGeneration;

		const now = Date.now();
		const convId = `subconv-${now}-${randomUUID().slice(0, 8)}`;
		const effectiveParentId = parentId || this.activeConvId;
		const effectiveType = type || "general";
		const effectiveTitle = title ?? subagentTitle(prompt);
		const targetCwd = cwd || this.cwd;

		let subDriver: BaseAgentDriver;
		if (this.driverFactory) {
			subDriver = this.driverFactory(targetCwd);
		} else if ((this.driver.constructor as any) && typeof (this.driver.constructor as any) === "function") {
			try {
				subDriver = new (this.driver.constructor as any)(targetCwd);
			} catch {
				subDriver = this.driver;
			}
		} else {
			subDriver = this.driver;
		}

		const settingsDefaultModel = this.stateStore?.getSettings(this.clientId)?.subagentDefaultModel ?? null;
		const modelPolicy = await applySubagentModelPolicy({
			input: {
				requestedModel: model,
				templateModel: template?.model,
				defaultModel: settingsDefaultModel,
				parentModel: this.currentModel,
			},
			tryApply: async (candidateModel, source) => {
				let modelError: string | undefined;
				if (typeof subDriver.setModel !== "function") {
					modelError = pick(
						this.lang as ServerLang,
						`${subDriver.name} 引擎不支持切换模型`,
						`The ${subDriver.name} engine cannot switch models`,
					);
				} else {
					try {
						await subDriver.setModel(candidateModel);
					} catch (err: unknown) {
						modelError = err instanceof Error ? err.message : String(err);
					}
				}
				if (modelError === undefined) return;
				if (source === "explicit") {
					if (subDriver !== this.driver) {
						try {
							void subDriver.dispose();
						} catch {}
					}
					throw new Error(
						pick(
							this.lang as ServerLang,
							`子代理跑在同一引擎（${this.engine}）上，模型「${candidateModel}」不在它的模型目录里：${modelError}。` +
								`要派给 keel 侧模型，请在 keel 引擎的会话里派发（或用不指定 --model 的本引擎模型）。`,
							`Subagents run on the SAME engine (${this.engine}); model "${candidateModel}" is not in its catalog: ${modelError}. ` +
								`To delegate to a keel-side model, dispatch from a keel-engine conversation (or omit --model to use this engine's model).`,
						),
					);
				}
				throw new Error(modelError);
			},
			onFallbackWarning: (source, failedModel, err) => {
				const reason = err instanceof Error ? err.message : String(err);
				if (source === "default") {
					this.emitNotice(
						"warning",
						`子代理默认模型在当前引擎不可用（将尝试跟随主对话）：${failedModel}（${reason}）`,
						`Subagent default model unavailable on ${this.engine}, falling back to parent: ${failedModel} (${reason})`,
					);
				} else {
					this.emitNotice(
						"warning",
						`子代理继承主对话模型失败（将按引擎默认模型运行）：${failedModel}（${reason}）`,
						`Failed to inherit parent model for subagent, keeping engine default: ${failedModel} (${reason})`,
					);
				}
			},
		});

		const effectiveModel = modelPolicy.appliedModel ?? undefined;

		// 档位必须赶在 sendPrompt 之前落到驱动上（支持集按刚换过的模型算）。
		const thinkingLevel = resolveSubagentThinking(
			plan.thinking,
			subDriver.getSupportedThinkingLevels?.(effectiveModel),
		);
		if (thinkingLevel) subDriver.setThinkingLevel?.(thinkingLevel);

		const subConv: UniversalConversation = {
			id: convId,
			title: effectiveTitle,
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: `u-${now}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: now,
				},
			],
			isEphemeral: !persist,
			isSubagent: true,
			subagentType: effectiveType,
			subagentPrompt: prompt,
			subagentParentId: effectiveParentId,
			subagentState: "running",
			subagentStreaming: true,
			// 与 pi 引擎同一判据（`shouldAutoNotify`）：不传/true 都通知，`false` 才关。
			subagentNotifyOnDone: shouldAutoNotify(notifyOnDone),
			subagentTemplate: template,
			subagentModel: effectiveModel,
			stats: this.emptyStats(),
		};

		this.conversations.set(convId, subConv);
		if (persist) {
			await this.store.saveConversation(targetCwd, subConv);
		}
		this.subagentDrivers.set(convId, subDriver);

		this.flushSnapshot();
		void this.refreshSessions();

		if (this.disposed || generation !== this.projectGeneration || this.subagentDrivers.get(convId) !== subDriver)
			return { convId };
		// 派发方（工具侧）可能带着 AbortSignal：取消就停这一条子代理，不误伤同引擎的其它运行。
		spec.signal?.addEventListener(
			"abort",
			() => {
				if (this.subagentDrivers.get(convId) === subDriver) void this.stopSubagent(convId);
			},
			{ once: true },
		);
		void this.runSubagent(convId, subDriver, effectivePrompt, targetCwd);

		return { convId };
	}

	private async runSubagent(convId: string, subDriver: BaseAgentDriver, prompt: string, cwd: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv) return;
		const generation = this.projectGeneration;
		const isCurrent = () =>
			!this.disposed && generation === this.projectGeneration && this.subagentDrivers.get(convId) === subDriver;

		const now = Date.now();
		const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
		let assistantText = "";

		const assistantMsg: UiMessage = {
			id: assistantMsgId,
			role: "assistant",
			content: [],
			timestamp: now,
			model: conv.subagentModel,
		};
		conv.messages.push(assistantMsg);

		const sink: AgentEventSink = {
			// Subagent prompts surface in the PARENT conversation. Without this the driver
			// cannot tell it has a channel (see AgentEventSink.supportsApproval) and the CLI
			// would wait forever on a prompt nobody answers.
			supportsApproval: true,
			onApprovalRequest: (requestId, toolName, params) => {
				const title = conv.title || "子代理";
				// Same rails as the parent: deny when nobody is attached, watchdog for
				// unattended clients, and answer on the subagent's own driver.
				this.requestApproval(requestId, toolName, params, subDriver, {
					idPrefix: `sa-${conv.id}-`,
					reason: `子代理请求执行（${title}）`,
					reasonEn: `Subagent request (${title})`,
					conversationTitle: title,
					// The prompt is answered while the user sits in the parent conversation; `activeConvId`
					// would send the dialog's "jump to conversation" to whatever tab happens to be open.
					conversationId: conv.subagentParentId ?? this.activeConvId ?? undefined,
				});
			},
			onSessionStarted: (sessionId) => {
				conv.driverSessionId = sessionId;
				if (!conv.isEphemeral) this.store.queueWrite(cwd, conv);
			},
			onThinkingDelta: (delta: string) => {
				const lastBlock = assistantMsg.content.at(-1);
				if (lastBlock?.type === "thinking") {
					lastBlock.thinking += delta;
				} else {
					assistantMsg.content.push({ type: "thinking", thinking: delta });
				}
				if (this.activeConvId === convId) {
					// 子代理把 delta **原地**写进已入列的那条消息（不像主回合走 `streamingMessage`）：
					// 增量帧装不下这种变化（`appended` 只会是空的），只能要一帧整包。
					this.scheduleThrottledSnapshot(true);
				}
			},
			onTextDelta: (delta: string) => {
				assistantText += delta;
				const lastBlock = assistantMsg.content[assistantMsg.content.length - 1];
				if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
					(lastBlock as UiTextBlock).text += delta;
				} else {
					assistantMsg.content.push({ type: "text", text: delta });
				}
				if (this.activeConvId === convId) {
					this.scheduleThrottledSnapshot(true);
				}
			},
			onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
				assistantMsg.content.push(makeToolCallBlock(callId, toolName, args));
				if (this.activeConvId === convId) {
					this.scheduleThrottledSnapshot(true);
				}
			},
			onToolArgs: (callId: string, args: Record<string, unknown>) => {
				if (applyToolCallArgs(assistantMsg.content, callId, args) && this.activeConvId === convId) {
					this.scheduleThrottledSnapshot(true);
				}
			},
			onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
				const toolMsg: UiMessage = {
					id: `t-${callId}`,
					role: "toolResult",
					toolCallId: callId,
					content: [{ type: "text", text: result.output ?? result.error ?? "" }],
					isError: Boolean(result.error),
					timestamp: Date.now(),
				};
				conv.messages.push(toolMsg);
				if (this.activeConvId === convId) {
					// 同一个合帧窗口里前面可能已经有过原地追写，所以这里也要求整包。
					this.scheduleThrottledSnapshot(true);
				}
			},
			onTurnComplete: (meta?: AgentTurnMeta) => {
				conv.subagentStreaming = false;
				conv.subagentState = conv.subagentCanceled ? "canceled" : "done";
				conv.updatedAt = Date.now();
				if (meta?.usage && conv.stats) {
					conv.stats.tokens.input += meta.usage.inputTokens ?? 0;
					conv.stats.tokens.output += meta.usage.outputTokens ?? 0;
					conv.stats.tokens.cacheRead += meta.usage.cacheReadTokens ?? 0;
					conv.stats.tokens.cacheWrite += meta.usage.cacheWriteTokens ?? 0;
					conv.stats.tokens.total = conv.stats.tokens.input + conv.stats.tokens.output;
					conv.stats.cost += this.settleTurnCost(conv, subDriver, meta);
				}
				// 落盘前先把中断留下的孤儿 toolCall 补成终态（#1113）：左栏与工卡不能对不上。
				closeOrphanToolCalls(conv, assistantMsg.id);
				if (!conv.isEphemeral) {
					this.store.queueWrite(cwd, conv);
				}
				this.subagentDrivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				this.notifySubagentWaitListeners();
				this.flushSnapshot();
				void this.refreshSessions();
				this.notifySubagentSettled(conv, "done");
			},
			onError: (err: Error | string) => {
				const errMsg = typeof err === "string" ? err : err.message;
				conv.subagentError = errMsg;
				conv.subagentStreaming = false;
				conv.subagentState = "done";
				conv.updatedAt = Date.now();
				closeOrphanToolCalls(conv, assistantMsg.id);
				if (!conv.isEphemeral) {
					this.store.queueWrite(cwd, conv);
				}
				this.subagentDrivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				this.notifySubagentWaitListeners();
				this.flushSnapshot();
				void this.refreshSessions();
				// 失败也走完成通知（与 pi 引擎同一口径）：父对话拿到原因，而不是一句无声的 done。
				this.notifySubagentSettled(conv, "failed", errMsg);
			},
		};

		try {
			if (subDriver.createSession) {
				const sid = await subDriver.createSession();
				conv.driverSessionId = sid;
			}
			if (!isCurrent()) return;
			await subDriver.sendPrompt(prompt, undefined, this.guardSink(sink, isCurrent, isCurrent));
		} catch (err: unknown) {
			if (!isCurrent()) return;
			const msg = err instanceof Error ? err.message : String(err);
			sink.onError(msg);
		}
	}

	async getSubagentResult(convId: string): Promise<SubagentSnapshot> {
		const conv = this.conversations.get(convId);
		if (!conv || !conv.isSubagent) {
			throw new Error(`Subagent ${convId} not found`);
		}
		return this.subagentToSnapshot(conv);
	}

	private extractSubagentOutput(conv: UniversalConversation): string {
		const assistantMsgs = conv.messages.filter((m) => m.role === "assistant");
		const pieces: string[] = [];
		for (const m of assistantMsgs) {
			for (const b of m.content) {
				if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
					pieces.push((b as UiTextBlock).text);
				}
			}
		}
		return pieces.join("\n").trim();
	}

	private subagentToSnapshot(conv: UniversalConversation): SubagentSnapshot {
		const output = this.extractSubagentOutput(conv);
		const state: SubagentState =
			conv.subagentState ?? (conv.subagentStreaming ? "running" : conv.subagentCanceled ? "canceled" : "done");
		return {
			convId: conv.id,
			type: conv.subagentType ?? "general",
			title: conv.title,
			prompt: conv.subagentPrompt ?? "",
			state,
			streaming: Boolean(conv.subagentStreaming),
			error: conv.subagentError,
			canceled: conv.subagentCanceled,
			messageCount: conv.messages.length,
			// #1199 activity: conv.updatedAt is touched on every sink event, so it can be fresher than the last message timestamp.
			...deriveSubagentActivity(conv.messages, conv.updatedAt),
			model: conv.subagentModel,
			output,
			parentId: conv.subagentParentId,
			persisted: !conv.isEphemeral,
			handoffTo: conv.subagentHandoffTo ? [...conv.subagentHandoffTo] : undefined,
			handoffFrom: conv.subagentHandoffFrom ? [...conv.subagentHandoffFrom] : undefined,
		};
	}

	/**
	 * The driver that owns a native child's ACP connection: the root of its parent chain.
	 * Children are announced on that run's connection, and nested children may sit under
	 * another native child, so walk `subagentParentId` up to the root conversation.
	 */
	private rootDriverForNativeSubagent(conv: UniversalConversation): BaseAgentDriver | undefined {
		let cur: UniversalConversation | undefined = conv;
		const seen = new Set<string>();
		while (cur?.subagentParentId) {
			if (seen.has(cur.id)) return undefined;
			seen.add(cur.id);
			cur = this.conversations.get(cur.subagentParentId);
		}
		if (!cur || cur.isSubagent) return undefined;
		return this.conversationDrivers.get(cur.id) ?? (cur.id === this.activeConvId ? this.driver : undefined);
	}

	async stopSubagent(convId: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv) return;

		// Native (ACP) children have no host-side driver: only the engine can cancel them,
		// and only while the child advertised `capabilities.cancel`.
		if (conv.subagentReadOnly) {
			if (!conv.subagentStreaming) return;
			const sessionId = conv.subagentAcpSessionId ?? "";
			if (!conv.subagentCancelable || !sessionId) {
				this.emitNotice(
					"warning",
					`子代理「${conv.title}」未声明可取消，无法单独停止；请等待它自行结束`,
					`Subagent "${conv.title}" did not advertise cancel support; it cannot be stopped individually.`,
				);
				return;
			}
			const driver = this.rootDriverForNativeSubagent(conv);
			const cancelled = driver ? await driver.cancelSubagent?.(sessionId) : false;
			if (cancelled) {
				conv.updatedAt = Date.now();
				this.emitNotice(
					"info",
					`已请求停止子代理「${conv.title}」，等待引擎收尾`,
					`Requested stop for subagent "${conv.title}"; waiting for the engine to settle it`,
				);
			} else {
				this.emitNotice(
					"warning",
					`无法停止子代理「${conv.title}」：引擎当前不可取消（能力已撤回或父回合已结束）`,
					`Could not stop subagent "${conv.title}": the engine cannot cancel it right now (capability withdrawn or parent turn ended)`,
				);
			}
			return;
		}

		conv.subagentCanceled = true;
		conv.subagentStreaming = false;
		conv.subagentState = "canceled";
		conv.updatedAt = Date.now();

		const driver = this.subagentDrivers.get(convId);
		if (driver) {
			this.subagentDrivers.delete(convId);
			try {
				await driver.abort();
				void driver.dispose();
			} catch {}
		}

		this.notifySubagentWaitListeners();
		this.flushSnapshot();
		void this.refreshSessions();
	}

	async waitSubagents(timeoutSeconds?: number, runIds?: string[], callerId?: string): Promise<SubagentSnapshot[]> {
		const waitCapMs = computeWaitCapMs();
		const requestedMs =
			typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.floor(timeoutSeconds * 1000) : waitCapMs;
		const effectiveTimeoutMs = Math.min(requestedMs, waitCapMs);

		const targetIds =
			runIds && runIds.length > 0
				? new Set(runIds)
				: new Set(
						Array.from(this.conversations.values())
							.filter((c) => c.isSubagent && (!callerId || c.subagentParentId === callerId))
							.map((c) => c.id),
					);

		const checkFinished = (): { finished: boolean; snapshots: SubagentSnapshot[] } => {
			const snapshots: SubagentSnapshot[] = [];
			let allDone = true;
			for (const id of targetIds) {
				const conv = this.conversations.get(id);
				if (!conv) continue;
				const snap = this.subagentToSnapshot(conv);
				snapshots.push(snap);
				if (!isSubagentTerminal(snap)) {
					allDone = false;
				}
			}
			return { finished: allDone, snapshots };
		};

		const initial = checkFinished();
		if (initial.finished) {
			return initial.snapshots;
		}

		return new Promise<SubagentSnapshot[]>((resolve) => {
			let timer: NodeJS.Timeout | null = null;

			const onUpdate = () => {
				const result = checkFinished();
				if (result.finished) {
					cleanup();
					resolve(result.snapshots);
				}
			};

			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				this.subagentWaitListeners.delete(onUpdate);
			};

			timer = setTimeout(() => {
				cleanup();
				const result = checkFinished();
				resolve(result.snapshots);
			}, effectiveTimeoutMs);

			this.subagentWaitListeners.add(onUpdate);
		});
	}

	private notifySubagentWaitListeners(): void {
		for (const listener of this.subagentWaitListeners) {
			try {
				listener();
			} catch {}
		}
	}

	/**
	 * 通用引擎没有逐运行的结算边沿，只能借用「子代理状态变化」监听：
	 * 唤醒后由等待循环自己重新判定，语义与 pi 引擎一致。
	 */
	private waitForSubagentChange(
		ids: string[],
		opts: { timeoutMs: number; signal?: AbortSignal },
	): Promise<SettleWakeReason> {
		void ids;
		if (opts.signal?.aborted) return Promise.resolve("aborted");
		if (opts.timeoutMs <= 0) return Promise.resolve("timeout");
		return new Promise<SettleWakeReason>((resolve) => {
			let done = false;
			let timer: NodeJS.Timeout | undefined;
			const finish = (reason: SettleWakeReason): void => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				this.subagentWaitListeners.delete(onChange);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve(reason);
			};
			const onChange = (): void => finish("changed");
			const onAbort = (): void => finish("aborted");
			timer = setTimeout(() => finish("timeout"), Math.max(1, Math.floor(opts.timeoutMs)));
			timer.unref?.();
			this.subagentWaitListeners.add(onChange);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	listSubagents(scope: "all" | "subagent" | "persistent" = "all"): SubagentSnapshot[] {
		const snaps: SubagentSnapshot[] = [];
		for (const conv of this.conversations.values()) {
			if (!conv.isSubagent) continue;
			if (scope === "persistent" && conv.isEphemeral) continue;
			if (scope === "subagent" && !conv.isEphemeral) continue;
			snaps.push(this.subagentToSnapshot(conv));
		}
		return snaps;
	}

	async steerSubagent(convId: string, message: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv || !conv.isSubagent) {
			throw new Error(`Subagent ${convId} not found`);
		}
		conv.messages.push({
			id: `u-${Date.now()}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text: message }],
			timestamp: Date.now(),
		});
		conv.updatedAt = Date.now();
		this.flushSnapshot();
	}

	async handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void> {
		const fromConv = this.conversations.get(fromRunId);
		const toConv = this.conversations.get(toRunId);
		if (!toConv) {
			throw new Error(`Target subagent ${toRunId} not found`);
		}

		if (fromConv) {
			fromConv.subagentHandoffTo = fromConv.subagentHandoffTo ? [...fromConv.subagentHandoffTo, toRunId] : [toRunId];
		}
		toConv.subagentHandoffFrom = toConv.subagentHandoffFrom ? [...toConv.subagentHandoffFrom, fromRunId] : [fromRunId];

		const record: SubagentHandoffRecord = {
			fromRunId,
			toRunId,
			timestamp: Date.now(),
		};
		this.subagentHandoffs = recordSubagentHandoff(this.subagentHandoffs, record, 50);

		const now = Date.now();
		const fromType = fromConv?.subagentType ?? "peer";
		toConv.messages.push({
			id: `handoff-${now}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text: formatSubagentHandoffMessage(fromType, fromRunId, payload) }],
			timestamp: now,
		});
		toConv.updatedAt = now;
		this.flushSnapshot();
	}

	dispose(): void {
		this.disposed = true;
		this.clearDetachGrace();
		if (this.acpReplay.timer) {
			clearTimeout(this.acpReplay.timer);
			this.acpReplay.timer = null;
		}
		this.acpReplay.pending = null;
		for (const item of this.askWaiter.list()) {
			this.askWaiter.cancelConversation(item.conversationId, "Session disposed");
		}
		this.denyPendingApprovals("disposed");
		for (const entry of this.pendingPageCalls.values()) {
			clearTimeout(entry.timer);
			entry.resolve({ ok: false, error: "disposed" });
		}
		this.pendingPageCalls.clear();
		for (const entry of this.pendingPhoneCalls.values()) {
			clearTimeout(entry.timer);
			entry.resolve({ ok: false, error: "disposed" });
		}
		this.pendingPhoneCalls.clear();
		for (const turn of this.activeTurns.values()) this.finalizeTurn(turn);
		this.projectGeneration++;
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
			this.snapshotTimer = null;
		}
		for (const driver of this.subagentDrivers.values()) {
			try {
				void driver.abort();
				void driver.dispose();
			} catch {}
		}
		this.subagentDrivers.clear();
		this.subagentWaitListeners.clear();
		this.files.unwatchDir();
		this.bg.stop();
		this.modelAdmin.dispose();
		this.webUi.dispose();
		this.terminals.killAll({ shutdown: true });
		for (const driver of new Set([this.driver, ...this.conversationDrivers.values()])) {
			try {
				void driver.abort();
				void driver.dispose();
			} catch {}
		}
		this.conversationDrivers.clear();
	}
}
