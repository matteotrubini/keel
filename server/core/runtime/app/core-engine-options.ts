import type { ServerMessage } from "../protocol.js";
import type { ModelAdminPort, ModelAdminSinks } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { PluginToolSyncPort } from "../contracts/plugin.js";
import type { WorktreePort } from "../contracts/worktree.js";
import type { RemoteSdkOperationsFactory } from "../contracts/remote-ops.js";
import type { GoalRunPort } from "../contracts/goals.js";
import type { GoalRunSinks } from "../domains/goals/index.js";
import type { ServerLang } from "../i18n.js";
import type { HostFaceFactories } from "./host-faces.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { TerminalManagerLike } from "../engine-service.js";
import type { CoreMcpProjectsPort } from "../contracts/plugins.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolPorts } from "../contracts/host-tools.js";

export type {
	CoreBackgroundSinks,
	CoreChatModeSinks,
	CoreEngineExtrasSinks,
	CoreFilesSinks,
	CoreNativeCliSinks,
	CorePluginsSinks,
	CoreSandboxSinks,
	CoreScmCommitMessageSinks,
	CoreSettingsSinks,
	CoreWorkspaceSinks,
	HostFaceDeps,
	HostFaceFactories,
	HostFaces,
} from "./host-faces.js";

/** 门面的装配参数：宿主注入的能力都在这里（内核不认识宿主模块）。
 * 宿主面工厂（设置/文件/插件/沙盒/后台/终端面…）的形状定义在 `HostFaceFactories`，那边也是装配点。
 */
export interface CoreEngineOptions extends HostFaceFactories {
	/**
	 * 换活动对话时「保留还是退役」里只有宿主知道的几项（子代理运行 / 等唤醒订阅 / 在跑的后台任务 /
	 * 终端 / 目标评审 / 问卷 / 投递在飞）。判据单源在 `domains/sessions/retain.ts`，这里只交证据。
	 * 缺省 = 只按内核自己认得的判（少保留几项，绝不凭空保留）。
	 */
	retainEvidence?: (
		clientId: string,
		conversation: Conversation,
	) => Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;
	/**
	 * 截断历史（编辑重问 / 重新生成）前取消被丢弃分支里创建、还没启动的定时任务（#966）。
	 *
	 * 宿主实现固定是 `SchedulerStore.cancelUnstartedFromCalls`（它同时负责「先落盘、后 commit」的顺序）。
	 * 缺省 = 不取消：那条被编辑掉的 `schedule` 工具调用会留下一个照样触发的任务，用户只会觉得「见鬼」。
	 */
	cancelDiscardedSchedules?: (input: import("../domains/turns/index.js").CancelDiscardedInput) => Promise<void>;
	/**
	 * LSP 面（宿主实现：宿主叶子 `server/lsp-tool.ts` 的 `getLiveLspDiagnostics` / `makeLspTool`）。
	 * 语言客户端与语言服务器子进程全在宿主（内核不 spawn），这里只拿「一次诊断查询」与「工具定义」。
	 * 缺省 = 能力未接：`patch` 不附带诊断、`lsp` 工具不注册（老口径本来就是尽力而为，不抛）。
	 */
	lsp?: LspPort;
	/**
	 * 定义归宿主的工具（`schedule` / `present_files` / `skill`…）：内核只决定「挂给哪个对话」，
	 * 实现与判定全在宿主叶子。缺省 = 能力未接，对应工具不注册（不留空壳开关）。
	 */
	hostTools?: HostToolPorts;
	/**
	 * 无在线桌面端/浏览器连接时，后台会话（如定时任务）调用 `browser_page` 的无头浏览器兜底实现。
	 */
	headlessPageCall?: import("../contracts/page.js").PageCallFn;
	version: string;
	attach?: boolean;
	agentDir?: string;
	/** 孤儿运行时过户给新 clientId 时的回调（让宿主把按 clientId 索引的视图/映射一起迁移）。 */
	onClientAdopted?(oldId: string, newId: string): void;
	/** 跨引擎同项目并行对话查询（宿主汇总其他引擎的运行者），供 `checkParallelWork` 弹出 UI 并行提醒。 */
	externalParallelPeers?: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	/** 设置存储端口实例（宿主 `server/core-state-adapter.ts`）；引擎的设置/项目/模型记忆全读它。 */
	stateStore: SettingsStorePort;
	/** 模型/供应商管理面工厂（宿主实现：`server/core-model-adapter.ts`）；缺省 = 能力未接。 */
	modelAdmin?: (sinks: ModelAdminSinks) => ModelAdminPort;
	/** Git 工作树面工厂（宿主实现：`server/core-worktree-adapter.ts`）；缺省 = 能力未接。 */
	worktree?: () => WorktreePort;
	/** 终端管理器工厂（宿主叶子 `TerminalManager`）；缺省 = 终端能力未接。 */
	terminalManager?: (input: {
		emit: (msg: ServerMessage) => void;
		cwd: () => string;
		lang: () => ServerLang;
	}) => TerminalManagerLike;
	/**
	 * 终端接管 bash 的宿主工厂（`server/terminals.ts` 的 `makeTerminalBashTool`）：
	 * 设置 `terminalBash` 开着时 bash 换成可见终端实现；缺省 = 只有 SDK 原生 bash。
	 */
	terminalBash?: import("../contracts/terminal-bash.js").TerminalBashFactory;
	/** 自定义命令文件的路径解析（远程工作区落会话目录）；缺省由运行时拼本地路径。 */
	commandsPathOf?: (workspaceRoot: string) => string;
	/** 目标运行面工厂（宿主实现 `server/core-goal-run-adapter.ts`）；缺省 = 未接（三个 handler 同步抛）。 */
	goalRun?: (sinks: GoalRunSinks) => GoalRunPort;
	/** 远程工作区的 SDK 文件操作（宿主实现）；缺省 = 全是本地工具。 */
	remoteOpsOf?: RemoteSdkOperationsFactory;
	/** 换完模型后的宿主收尾（压缩预留重算 / 插件通知）：C 类能力一律留在宿主。 */
	onSessionModelChanged?: (clientId: string, conversationId: string) => void;
	/**
	 * 插件工具「装进已开会话」的宿主口（宿主实现：`server/core-plugin-tool-sync-adapter.ts`，
	 * 包 `server/plugins.ts` 的 `syncPluginToolsIntoSession`）。缺省 = 不就地刷新：插件工具仍然在
	 * **每次开会话时**装配（`customToolsFor`），只是已开的会话要等下一轮换会话才跟上。
	 * 这里不是能力门禁：没注入就只是「没有这个钩子」，不抛 `CoreEngineNotReadyError`。
	 */
	pluginToolSync?: () => PluginToolSyncPort | undefined;
	/** MCP 项目运行时（宿主 `McpProjectRuntimeRegistry`）：开会话时 retain/prepare，关会话时释放。 */
	mcpProjects?: () => CoreMcpProjectsPort | undefined;
	/**
	 * 压缩 sidecar（#1042）：宿主 `server/compaction-state.ts` 实现。
	 * 内核用它落「上次压缩被中断」标记（进程在压缩中途被杀后，重启打开要能提示一句）。
	 */
	compactionMarker?: import("./session-compaction.js").CompactionMarkerPort;
	/**
	 * 待执行压缩正文的 sidecar（宿主 `server/pending-checkpoint-store.ts`）：
	 * `compact_context` 登记时落一份，重启后打开会话时读回来补做。
	 */
	pendingCheckpoint?: import("./manual-compaction.js").PendingCheckpointStorePort;
	/**
	 * 行内暗号（`[[conv:rename:…]]` / `[[notify:…]]`）执行面：宿主实现 `server/marker-service.ts`。
	 *
	 * 只在**回合收口**时把该轮 assistant 的原始文本（尚未 strip 标记的那份）交给宿主——
	 * 暗号是「写在正文里、由前端隐藏」的状态指令，落点必须和正文同源，所以不能事后从投影里反推。
	 * 缺省 = 能力未接：宿主不接这条线时，提示词里也不该教这些标记（见 `buildGuidance` 的能力门）。
	 */
	markers?: (sinks: TurnMarkerSinks) => TurnMarkerPort | undefined;
}

/** 暗号执行端要用的几件宿主侧能力（与 `settingsFrame` 同一套语义：只给窄面）。 */
export interface TurnMarkerSinks {
	clientId: string;
	emit: (msg: ServerMessage) => void;
	isDisposed: () => boolean;
	lang: () => ServerLang;
}

/** 回合收口时内核回调宿主：`textOf()` 惰性取「该轮最后一条 assistant 原文」。 */
export interface TurnMarkerPort {
	onTurnSettled(conversationId: string, textOf: () => string): void;
	/**
	 * 该对话当前的「建议操作」按钮（`[[action:suggest:…]]` 的产物）。
	 * 快照每次整体替换客户端 state，所以这项必须**每次出帧都带上**，否则按钮亮一帧就消失。
	 */
	actionsOf?(conversationId: string): import("../protocol.js").UiActionSuggestion[] | null;
	/** 客户端运行时销毁时调用，供宿主清理客户端级状态（如 `markerServices` 表项）。 */
	dispose?(): void;
}
