import type {
	AgentEngineCapabilities,
	PlanState,
	QueuedPromptItem,
	SandboxInfo,
	UiMessage,
	UiModelInfo,
	UiState,
	UiToolApproval,
	WorktreeInfo,
} from "../protocol.js";
import type { SnapshotAgentPresetView } from "./presets.js";

/**
 * 出帧内容的两半：`light`（除 `messages` 外的一切，含本帧 `rev`）+ `messages`。
 *
 * 这是**引擎与宿主之间的交付契约**：引擎只产内容（拼一份、算一次内容键），
 * 「这一帧对某个 sink 发不发 / 全量还是增量」由宿主的出帧闸判（`domains/snapshots/channel.ts`，
 * 每个 sink 一份基线）。引擎侧不得自己决定帧种类——两个引擎一个在窗内一个在窗外时，
 * 判定必然分叉（一个 60ms 一帧全量、另一个发增量）。
 */
export type SnapshotLight = Omit<UiState, "messages">;

export interface SnapshotProduct {
	conversationId: string;
	rev: number;
	/** `snapshotContentKey(light)` 的结果：内容指纹只在生产者算一次。 */
	contentKey: string;
	light: SnapshotLight;
	messages: UiMessage[];
	/** 与 `messages` 逐条对齐的消息 id（顺序敏感：前缀判定与 `appended` 切片都用它）。 */
	ids: readonly string[];
}

/** 一个 sink 身份在内核里是**不透明句柄**：宿主用它定位「这条连接的基线」（`get_state` 是 per-connection 的）。 */
export type SnapshotSinkHandle = unknown;

/** 交付选项：`force` = 别信基线（改过已入列消息 / 客户端自报没状态）；`since` = 客户端自报的 rev。 */
export interface SnapshotDeliveryOptions {
	force?: boolean;
	since?: number;
	sink?: SnapshotSinkHandle;
}

/** 出帧时与「当前对话」无关的进程级信息。 */
export interface SnapshotEnvView {
	clientId: string;
	cwd: string;
	workspaceRoots?: readonly string[];
	homeDir?: string;
	desktopDir?: string;
	settingsVersion: number;
	piConfigured: boolean;
	piAgentInstalled: boolean;
	capabilities?: AgentEngineCapabilities;
	/** 沙盒 / Git 工作树的全貌：进程级（跟着 cwd 走，不跟对话），由宿主端口刷。 */
	sandbox?: SandboxInfo | null;
	worktree?: WorktreeInfo | null;
}

export interface ConversationRetry {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
}

/** 出帧时「当前对话」的可见面。域逐步接上，缺省项由构建器补安全值。 */
export interface SnapshotConversationView {
	conversationId: string;
	sessionId: string;
	sessionFile?: string;
	/** 临时对话（会话在内存里，不落 `.jsonl`）：出帧时恒给布尔值。 */
	isEphemeral?: boolean;
	/**
	 * 会话统计（`UiState["stats"]`）：出帧只做投影，计数由会话 / 宿主给。
	 * 不给就不写，组帧回落 `EMPTY_STATS`（不编数）。
	 */
	stats?: UiState["stats"];
	messages: readonly UiMessage[];
	streamingMessage: UiMessage | null;
	isStreaming: boolean;
	model: UiModelInfo | null;
	thinkingLevel: string;
	availableThinkingLevels: readonly string[];
	tools: readonly string[];
	steering: readonly string[];
	followUp: readonly string[];
	queueEntries?: { steering: QueuedPromptItem[]; followUp: QueuedPromptItem[] };
	errorMessage?: string;
	/** 自动重试中：`auto_retry_start..auto_retry_end` 之间非空。 */
	retry?: ConversationRetry | null;
	/** 当前会话的 agent 预设（id / 本地化名 / 是否已锁）；缺省不出键。 */
	agentPreset?: SnapshotAgentPresetView | null;
	permission?: string | null;
	/**
	 * 计划看板（`PlanStore` 的投影）：**必须进快照**。
	 * 只靠 `plan_updated` 帧不够——帧是「变了一下」的通知，而任何一帧快照都会整体替换客户端的
	 * `state`（`reducer/snapshots.ts` 的 `snapshot` 分支），快照里没有 `plan` 就等于把看板抹掉：
	 * 模型调完 `plan_update`，看板亮不到一帧就消失（表现为「工具调了但没效果」）。
	 */
	plan?: PlanState | null;
	planMode?: boolean;
	delegateMode?: boolean;
	delegateConvId?: string | null;
	draft?: import("../composer-drafts.js").ComposerDraftValue | null;
	pendingApprovals?: UiToolApproval[];
	pendingQuestion?: import("../protocol.js").UiPendingQuestion | null;
	/**
	 * 建议操作按钮（`[[action:suggest:…]]` 的产物）。与 `plan` 同一个道理：快照整体替换客户端
	 * `state`，不带就等于把按钮抹掉——所以每次出帧都要投影这一项。
	 */
	actionSuggestions?: import("../protocol.js").UiActionSuggestion[] | null;
	/**
	 * 正在压缩上下文（#1042）：`compaction_start..compaction_end` 之间非空。
	 * 出帧时只在非空才写键（旧帧形状不变）。
	 */
	compaction?: { reason: string; startedAt: number } | null;
	/** 回合计时（#1054）：运行中只有 `startedAt`，收尾后补 `finishedAt`。 */
	turnTiming?: { startedAt: number; finishedAt?: number } | null;
	bot?: { id: string; name: string } | null;
	nativeCli?: import("../protocol.js").NativeCliConversation;
}

export interface SnapshotView {
	env: SnapshotEnvView;
	conversation: SnapshotConversationView | null;
}
