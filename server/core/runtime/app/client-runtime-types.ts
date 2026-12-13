import type { ClientId, ConversationId } from "../contracts/ids.js";
import type { SessionSummary } from "../protocol.js";
import type { ModelAdminPort, ModelMemoryPort } from "../contracts/model-admin.js";
import type { SettingsFramePort } from "../contracts/settings.js";
import type { SlashCommandsPort } from "../contracts/commands.js";
import type { FilesPort } from "../contracts/files.js";
import type { SandboxPort } from "../contracts/sandbox.js";
import type { WorkspaceHostPort } from "../contracts/workspace.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { WorktreePort } from "../contracts/worktree.js";
import type { BackgroundPort } from "../contracts/background.js";
import type { PluginsPort } from "../contracts/plugins.js";
import type { SessionSurface } from "./session-surface.js";
import type { GoalHostPorts } from "./goal-handlers.js";
import type { ClockPort, TransportPort } from "../contracts/ports.js";
import type { SnapshotConversationView, SnapshotEnvView } from "../contracts/snapshot-view.js";
import type { PresetTranscriptPort } from "../contracts/presets.js";
import type { ChatModeState, PresetState } from "../domains/tools/index.js";
import type { DispatchHandlers } from "../adapters/wire/index.js";
import type { DispatchSession } from "../engine-service.js";
import type { WorktreeInfo } from "../protocol.js";
import type { TurnInput } from "../contracts/session.js";
import type { ComposerDraftsStore } from "../composer-drafts.js";
import type { Conversation, ConversationInit, ConversationRegistry } from "../kernel/conversation/index.js";
import type { SnapshotProductBuilder, SnapshotPublisher } from "../domains/snapshots/index.js";
import type { TurnRunner, TurnRunnerDeps } from "../domains/turns/index.js";
import type { SessionListScanState } from "../session-list-scan.js";
import type { SessionRegistry } from "./session-registry.js";
import type { BashKills } from "../domains/background/index.js";
import type { ScmCommitMessagePort } from "../contracts/scm.js";
import type { NoteStructured } from "./note-delivery.js";
import type { ClientRuntime } from "./client-runtime.js";

export type ClientEnvView = Omit<SnapshotEnvView, "clientId" | "cwd" | "workspaceRoots">;

/** `persistSessionTitle` 的回执：SDK 最终落盘的标题（没写回时 void）。 */
export type SessionTitleResult = { title: string } | void;

/** 连接期帧：由组合根装配（适配器/域都在 app 层之外），运行时不自己认识它们。 */
export interface ClientFrames {
	pushSettings(): void;
	refreshSessions(): Promise<void>;
	/** 只重扫当前项目；`targetCwd` 不是当前项目时不动（别的项目的会话目录只有宿主认得）。 */
	refreshSessionsFor?(targetCwd: string): Promise<void>;
	/** 单条会话增量补丁（改名 / 关闭落回历史行），不等整目录重扫即可立即更新客户端与缓存。 */
	patchSession?(patch: { cwd: string; path: string; name?: string; pinned?: boolean; session?: SessionSummary }): void;
	pushProjects(): Promise<void>;
	listModels(): void;
	/** 全局默认模型帧（`default_model`）：换默认模型后必须显式推一次。 */
	pushDefaultModel(): void;
}

export interface ClientRuntimeOptions extends GoalHostPorts {
	clientId: ClientId;
	cwd: string;
	workspaceRoots?: readonly string[];
	onCwdChanged?: (cwd: string, roots: readonly string[]) => void;
	onConversationChanged?: () => void;
	/** 环境视图（`settingsVersion` / 探针真值）：thunk —— `installPiAgent` 之后要能翻真，不能是构造期快照。 */
	env: () => ClientEnvView;
	clock: ClockPort;
	transport: TransportPort;
	/** 对话可见面的来源；缺省用注册表里的空视图（域接上后注入）。 */
	viewOf?: (conversation: Conversation) => SnapshotConversationView;
	/** 预设运行态（app 层一份，与快照投影 / `selectAgentPreset` 共用）；缺省 = 两个预设 handler 同步抛。 */
	presets?: PresetState;
	/** 模式运行态（写工具闸门与快照投影那一份）：预设门禁要按它减工具。 */
	chatModes?: ChatModeState;
	/** 宿主侧的会话级权限条目读写（`server/core-preset-adapter.ts`）；缺省 = `setPermissionPreset` 同步抛。 */
	presetTranscript?: () => PresetTranscriptPort | undefined;
	/** 删会话文件前的路径谓词（缺省 fail-closed：一律拒绝）。 */ isAllowedPath?(path: string): boolean;
	/** 把归一后的标题追加进对话转录（缺省只改内存）；返回 SDK 最终落盘的标题。 */
	persistSessionTitle?(sessionFile: string, title: string): Promise<SessionTitleResult> | SessionTitleResult;
	/** 终端管理器来源（缺省 = 终端能力未接）。 */ terminalManagerFor?(conversationId: string): unknown;
	/** 当前语言（notice/工具文案用）。 */ getLang?(): string;
	/** 前端回包：审批。返回 true = 真的结算了这一条。 */
	resolveToolApproval?(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean;
	/** 前端回包：问卷（accepted 与 answerQuestion 两条协议分支共用）。 */
	resolveQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean;
	answerQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void>;
	builders?: SnapshotProductBuilder;
	sessions?: SessionRegistry;
	turnEvents?: TurnRunnerDeps["events"];
	onTurnError?: (conversationId: ConversationId, error: unknown) => void;
	/** 运行时销毁时的统一收口回调（如释放客户端级宿主端口）。 */
	onDispose?: () => void;
	/** 模型/供应商管理面（宿主实现）；缺省 = 该能力未接，相关 handler 抛 `CoreEngineNotReadyError`。 */
	modelAdmin?: ModelAdminPort;
	/** 设置帧/预设/审批规则库面（宿主实现）：用 thunk 才不会与运行时的帧出口成环。 */
	settingsFrame?: () => SettingsFramePort | undefined;
	/** 「关闭审批」时把待审批一次性放行。 */ releasePendingApprovals?(reason: string): number;
	/** 输入框草稿存储；缺省按 `cwd` 建一份（真实部署由组合根传 dataDir 下的路径）。 */
	drafts?: ComposerDraftsStore;
	/** 自定义命令文件落哪（远程工作区落会话目录是宿主知识）；缺省 = `<cwd>/.pi/commands.json`。 */
	commandsPathOf?: (workspaceRoot: string) => string;
	/** 后台任务面（宿主 `bg-servers` + `bg-tasks`）；缺省 = 该能力未接。 */
	background?: () => BackgroundPort | undefined;
	/** 对话级 bash 中止表（内核 `BashKills`，与工具登记同一份）；缺省 = 未接（`abortBash` 同步抛）。 */
	bashKills?: BashKills;
	/** SCM 提交信息生成面（宿主 `server/core-scm-adapter.ts`）；缺省 = `scmGenCommitMessage` 同步抛。 */
	scmCommitMessage?: () => ScmCommitMessagePort | undefined;
	/** 斜杠命令面（宿主 `SlashCommandsService`）；缺省 = 该能力未接。 */
	slashCommands?: () => SlashCommandsPort | undefined;
	/** 附件面（宿主 `server/attachments.ts`）；缺省 = 附件不发（asides 会说一句 warning，不静默丢）。 */
	attachments?: () => import("../contracts/attachments.js").AttachmentsPort | undefined;
	/** 文件 / 目录面（宿主 `FilesService`）；缺省 = 该能力未接。 */
	files?: () => FilesPort | undefined;
	/** 工作区绑定（换 cwd / 换额外根）的宿主侧：目标解析与换完的收尾；缺省 = 只认本地路径。 */
	workspaceHost?: () => WorkspaceHostPort | undefined;
	/** 沙盒面（宿主 `SandboxManager`）；缺省 = 该能力未接。 */
	sandbox?: () => SandboxPort | undefined;
	/** 设置存储（额外根持久化 + 会话钉住）；缺省 = 这两项未接。 */
	stateStore?: () => SettingsStorePort | undefined;
	/** Git 工作树面（宿主 `worktree-service`）；缺省 = 该能力未接。 */
	worktree?: () => WorktreePort | undefined;
	/** MCP / 技能 / 市场 / 插件更新面（宿主 `core-plugin-adapter`）；缺省 = 该能力未接。 */
	plugins?: () => PluginsPort | undefined;
	/** 原生 CLI 会话面（PTY / hook / 远程文件归宿主）；缺省 = 未接。 */
	nativeCli?: () => import("../contracts/native-cli.js").NativeCliPort | undefined;
	/**
	 * 内核这份 CLI 账（对话 ↔ 终端归属）；组合根持有它，`conversations` 帧才能按同一份投影状态。
	 * 缺省 = 帧里不带 CLI 信息（CLI 行会看起来像普通会话）。
	 */
	nativeCliState?: import("../domains/native-cli/index.js").NativeCliConversations;
	bots?: () => import("../contracts/bots.js").BotChatPort | undefined; // Bot 私聊的宿主面（注册表 + 转录锚点）；缺省 = 未接，`openBotChat` 同步抛。
	/** 工具信息面（宿主 `core-tool-info-adapter`：覆盖解析 + 载荷截断）；缺省 = 未接，两个 handler 同步抛。 */
	toolInfo?: () => import("../contracts/session.js").ToolInfoPort | undefined;
	/** 随手问上下文读取面（宿主 `core-quick-ask-adapter`：转录摘取 + 磁盘历史）；缺省 = 未接，调用即抛。 */
	quickAskConversation?: () => import("../contracts/quick-ask.js").QuickAskConversationReadPort | undefined;
	/** UI 桥（宿主 `core-ui-bridge-adapter`：dialog/overlay 表 + 装 CLI + 探针）；缺省 = 未接。 */
	uiBridge?: () => import("../contracts/ui-bridge.js").UiBridgePort | undefined;
	/** 引擎自带权限模式（同一个适配器，包 `universal-session` 的入口）；缺省 = 未接，`setClaudePermissionMode` 同步抛。 */
	enginePermissionMode?: () => import("../contracts/engine-extras.js").EnginePermissionModePort | undefined;
	/** `listCommands` / `saveCommands` 读写的目录（跟随当前对话的 cwd）。 */
	commandCwd?: () => string;
	/** 项目/全局模型记忆 + 供应商 key pin（宿主设置存储）；缺省 = 不落盘。 */
	modelMemory?: ModelMemoryPort;
	/** 取模型对象（由模型目录域提供）；缺省 = `setModel` 报错。 */
	resolveModel?(provider: string, id: string): Promise<unknown | undefined>;
	/** 换完模型后的宿主收尾（压缩预留重算、插件通知）：C 类能力一律留在宿主。 */
	onSessionModelChanged?(conversationId: ConversationId): void;
	/** 问卷待答队列查询。 */
	getQueuedQuestions?: () => import("../protocol.js").UiQueuedQuestion[];
	hasQuestionOf?: (conversationId: ConversationId) => boolean;
	elsewhere?: () => readonly import("../protocol.js").ElsewhereRunning[];
	findSessionOwner?: (
		sessionFile: string,
	) =>
		{ title: string; isStreaming: boolean; connected?: boolean; clientId: string; conversationId: string } | undefined;
	/** 换活动对话时的保留证据（宿主扫描的几份账）；缺省 = 只按内核自己认得的判。 */
	retainEvidence?(conversation: Conversation): Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;
	/**
	 * 截断历史前取消被丢弃分支里的未启动定时任务（#966）：宿主 `SchedulerStore.cancelUnstartedFromCalls`
	 * 是唯一实现，`dispatch-handlers` 只把它转成 `TurnsEditDeps.cancelDiscarded`。
	 */
	cancelDiscardedSchedules?(input: import("../domains/turns/index.js").CancelDiscardedInput): Promise<void>;
	/** 别处开着且没在跑 → 把那条对话过户到本客户端（跨客户端单一写者）。 */
	takeOverElsewhere?(owner: { clientId: string; conversationId: string }): Promise<boolean>;
	findRuntime?: (clientId: string) => ClientRuntime | undefined;
	checkParallelWork?: (conv: Conversation | undefined) => void;
}

/**
 * 分发表的装配面：`ClientRuntime` 用它认得的现成东西（选项、注册表、出帧闸、帧出口、工作区）
 * 喂给各域。**这里只列装配真正用到的成员**，不搬整张运行时——域仍然互不认识。
 *
 * 与 `ExtraHandlerRuntime` / `NativeCliRuntime` 同一手法：装配点认窄面，运行时不外泄私有字段。
 */
export interface DispatchRuntime {
	readonly clientId: ClientId;
	readonly options: ClientRuntimeOptions;
	readonly registry: ConversationRegistry<Conversation>;
	readonly publisher: SnapshotPublisher;
	readonly turns: TurnRunner;
	/** 输入框草稿（会话状态面读写它，落盘归 `ComposerDraftsStore`）。 */
	readonly drafts: ComposerDraftsStore;
	/** 每项目会话列表条数：`sessions` 帧与 `setSessionListLimit` 共读一份。 */
	readonly sessionLimits: Map<string, number>;
	/** 当前工作区（换 cwd 后就地改，禁用构造期快照）。 */
	readonly cwd: string;
	readonly roots: readonly string[];
	/** 连接是否已经被换掉 / 卸掉（断开之后一律不再出帧）。 */
	isDisposed(): boolean;
	/** 帧出口：连接期装配，没 attach 就同步抛 `CoreEngineNotReadyError`。 */
	requireFrames(): ClientFrames;
	/** 帧出口：没 attach 就是 `undefined`（「顺手推一帧」的成员不该因此报错）。 */
	optionalFrames(): ClientFrames | undefined;
	/** 会话实体重绑面（换目录 / 切会话 / 沙盒迁移共用一份原语）。 */
	surface(): SessionSurface;
	createConversation(init?: Partial<ConversationInit>): Conversation;
	/** 派生一个子对话：`persist` 缺省 = 一次性运行（不落盘），`true` = 普通对话（进历史）。 */
	openChildConversation(init: { parentId: string; title: string; cwd?: string; persist?: boolean }): Conversation;
	activeConversationId(): string | undefined;
	historyRoot(): string | undefined;
	historyRootFor(cwd: string): string | undefined;
	/** 历史扫描面（根 + 扁平根时的归属过滤）：`targetCwd` 缺省 = 当前项目。 */
	historyScanFor(targetCwd?: string): { root?: string; matchCwd?: string };
	historyState(): ReadonlyMap<string, SessionListScanState>;
	/** 重绑 / 钉住 / 编辑面共用的帧出口：全量刷一帧 + 会话帧 + 项目帧。 */
	rebindFrames(): {
		flush(forceFull?: boolean): void;
		pushSessions(): void;
		pushProjects(): void;
		refreshSessionsFor(cwd: string): Promise<void>;
	};
	/** 工作树全貌（工作树域发布、快照投影读）。 */
	currentWorktreeInfo(): WorktreeInfo | null;
	setWorktreeInfo(info: WorktreeInfo | null): void;
	/** 唯一喂轮出口（目标运行交接与 `prompt` handler 共用）。 */
	feedTurn(input: string | TurnInput, queue?: boolean): Promise<void>;
	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void>;
	/** 压缩门开后重投留队输入；返回是否真的排空了一条。 */
	drainParkedPrompts(conversationId: string): Promise<boolean>;
	/** 门关（压缩）时留给队的唯一去处（`TurnRunner.deliver()` 的 `park` 口）：返回 false = 对话已不收输入。 */
	parkTurn(conversationId: string, input: string | TurnInput): boolean;
	/** 把一句系统说明投回指定对话（`abortBash` / 后台任务通知）：带 `structured` 时落一条 custom 消息。 */
	noteConversation(conversationId: string, text: string, structured?: NoteStructured): Promise<void>;
	/** 推一帧 `conversations`（固化对话后由新转录重算这一帧）。 */
	pushConversations(): void;
	/** 分发表：私聊入口调用时才取（装配期取会与 `handlers()` 成环）。 */
	handlers(): DispatchSession;
	/** 设置帧（还没 attach 就不发）。 */
	pushSettings(): void;
}

/** 分发表 + 面外成员：`dispose()` 只在连接断开时调（挂起表的挂起 Promise 必须收口）。 */
export interface DispatchAssembly {
	handlers: DispatchHandlers;
	dispose(): void;
}
