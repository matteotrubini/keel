import type { ReactNode } from "react";
import type { Translate } from "../../i18n";
import { parseLpWeights } from "../../left-sections";
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	NativeCliConfig,
	PluginPanelGroup,
	PluginPanelItem,
	ProjectSummary,
	SessionSummary,
} from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { matchesUnreadKeys } from "../../unread-conversations";
import type { WorkspaceTransitionState } from "../../use-chat";

export interface LeftPanelProps {
	sessionFile: string | null;
	conversations: ConversationSummary[];
	elsewhere: ElsewhereRunning[];
	sessions: SessionSummary[];
	projects: ProjectSummary[];
	activeConversationId: string;
	sharedConversationOwner?: string;
	activeGroupId?: string | null;
	/** 当前对话绑定的 Bot（私聊）；用来高亮左栏「智能体」区的那一行。 */
	activeBotId?: string | null;
	projectSessions?: Record<string, SessionSummary[]>;
	projectSessionsHasMore?: Record<string, boolean>;
	projectSessionsPartial?: Record<string, boolean>;
	engine?: string;
	/** 每次成功握手 +1：重连后侧栏重新拉历史（#1041）。 */
	connectionEpoch?: number;
	panelSend: (
		msg:
			| { type: "new_chat"; cwd?: string; engine?: EngineId }
			| { type: "new_cli_chat"; config: NativeCliConfig; cwd?: string }
			| { type: "list_sessions"; path?: string; limit?: number }
			| { type: "list_projects" }
			| { type: "switch_session"; path: string; engine?: EngineId }
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "handoff_conversation"; id: string; engine: string; detailed?: boolean }
			| { type: "set_cwd"; path: string; name?: string }
			| { type: "remove_project"; path: string }
			| { type: "rename_project"; path: string; name: string }
			| { type: "destroy_sandbox"; path: string }
			| { type: "delete_session"; path: string; engine?: EngineId }
			| { type: "delete_project_sessions"; path: string }
			| { type: "rename_session"; path: string; name: string }
			| { type: "rename_conversation"; id: string; name: string }
			| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string }
			| { type: "dismiss_finished_subagents"; parentId?: string }
			| { type: "stop_subagent"; id: string }
			| { type: "persist_conversation"; id: string }
			| { type: "pin_conversation"; id: string; pinned: boolean }
			| { type: "pin_session"; path: string; pinned: boolean }
			| { type: "take_over_conversation"; owner: string; id: string }
			| { type: "open_shared_conversation"; owner: string; id: string; readOnly?: boolean }
			| { type: "open_scheduled_conversation"; taskId: string; conversationId?: string; sessionFile?: string }
			| { type: "peek_elsewhere_question"; owner: string; id: string }
			| { type: "make_dir"; path: string; setAsCwd?: boolean; name?: string },
	) => boolean;
	active: boolean;
	collapsible?: boolean;
	onToggleCollapse?: () => void;
	uiContextSession?: UiSlotEntry[];
	quickAskReferenceMenus?: boolean;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	uiLeftSessions?: UiSlotEntry[];
	uiContextProject?: UiSlotEntry[];
	uiProjectsActions?: UiSlotEntry[];
	uiLeftProject?: UiSlotEntry[];
	uiRunningActions?: UiSlotEntry[];
	uiHistoryActions?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
	uiSections?: UiSlotEntry[];
	renderPluginSectionBody?: (entry: UiSlotEntry) => ReactNode;
	uiPluginRunning?: PluginPanelGroup[];
	onPluginRunningAction?: (group: PluginPanelGroup, item: PluginPanelItem) => void;
	uiLeftRunning?: UiSlotEntry[];
	uiLeftHistory?: UiSlotEntry[];
	presetNames?: Record<string, string>;
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress"> | null;
	onOpenSandboxModal?: () => void;
	onCreateCli?: (cwd?: string) => void;
}

export interface CategoryTag {
	key: string;
	label: string;
}

export interface SessionMenuTarget {
	id: string;
	kind: "running" | "history" | "section" | "elsewhere";
	label: string;
	owner?: string;
	pseudo?: boolean;
	/**
	 * 该行自己的钉住状态。跨项目的历史行不在「当前项目的 sessions」里，
	 * 菜单只能靠它判断该显示「钉住」还是「取消钉住」（否则永远显示「钉住」）。
	 */
	pinned?: boolean;
}

export type LpWeights = Record<string, number>;

const CHANNEL_PREFIX_RE = /^\[(微信|feishu|飞书|dingtalk|钉钉|wechat|qq|telegram)[^\]]*\]\s*(.*)$/i;

export function categorizeTitle(
	rawTitle: string,
	flags: { fork?: boolean; scheduler?: boolean; tui?: boolean },
	t: Translate,
): { cleanTitle: string; categoryTag: CategoryTag | null } {
	const m = rawTitle.match(CHANNEL_PREFIX_RE);
	if (m) {
		const rawCh = m[1]!.toLowerCase();
		const label =
			rawCh.includes("微信") || rawCh === "wechat"
				? t("lpChannelWechat")
				: rawCh.includes("飞书") || rawCh === "feishu"
					? t("lpChannelFeishu")
					: rawCh.includes("钉钉") || rawCh === "dingtalk"
						? t("lpChannelDingtalk")
						: rawCh.toUpperCase();
		return { cleanTitle: m[2]?.trim() || rawTitle, categoryTag: { key: "wechat", label } };
	}
	if (flags.fork) return { cleanTitle: rawTitle, categoryTag: { key: "fork", label: t("lpBadgeFork") } };
	if (flags.scheduler) return { cleanTitle: rawTitle, categoryTag: { key: "scheduler", label: t("lpBadgeScheduler") } };
	if (flags.tui) return { cleanTitle: rawTitle, categoryTag: { key: "tui", label: "TUI" } };
	return { cleanTitle: rawTitle, categoryTag: null };
}

export function formatModified(ts: number): string {
	const d = new Date(ts);
	const now = new Date();
	const sameDay = d.toDateString() === now.toDateString();
	if (sameDay) {
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	}
	return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * 项目收起时，钉住的历史行仍然保持展开：钉住就是让它常驻，
 * 否则一收起项目它就从左栏消失，和没钉一样。
 */
export function isPinnedRowVisible(
	isCollapsed: boolean,
	block: { kind: "conversation" | "session"; target: { pinned?: boolean } },
): boolean {
	return isCollapsed && block.kind === "session" && Boolean(block.target.pinned);
}

export function isRowUnread(
	effectiveUnreadKeys: ReadonlySet<string> | undefined,
	keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string },
): boolean {
	// 判据单源：`unread-conversations.ts` 的 `matchesUnreadKeys`（store 内部用的也是它）。
	// 别在这里再写一份 trim/lower 的规则，两份一旦漂移就是「行上有蓝点、项目计数不动」。
	return matchesUnreadKeys(effectiveUnreadKeys, keys);
}

export { isEditableTarget } from "../../editable-target";

/**
 * 行内插槽的并集：`leftpanel.sessions`（不分行族）+ 本行族的展示区 + 本行族的动作区。
 * 顺序就是渲染顺序；`undefined` 一律当空数组（没有条目的行不多画占位）。
 */
export function rowInlineEntries(...groups: (UiSlotEntry[] | undefined)[]): UiSlotEntry[] {
	return groups.flatMap((group) => group ?? []);
}

/** 每个项目默认先渲染这么多条历史会话，其余靠「显示更多」逐页展开。 */
export const SESSION_ROWS_DEFAULT = 5;
/**
 * 折叠后仍保留子行挂载的项目数（只为让收起动画跑完）。
 * 「曾经展开过就永久挂载」会让每个项目长期挂一整套子行，随面板存活时间线性增长。
 */
export const LP_KEEP_MOUNTED_PROJECTS = 8;
/** 「显示更多」每点一次多渲染的条数。 */
export const SESSION_ROWS_STEP = 10;
/**
 * 首屏向服务端要的条数（服务端下限 `SESSION_LIST_MIN` 同值）。
 * 比首屏渲染的 5 条多要一些，多出来的当本地余量：下一次「显示更多」不用再跑一轮网络 + 磁盘扫描。
 * 服务端也只按这个数向前解析（约 80 个文件），不再无脑扫最新的 260 个。
 */
export const SESSION_LIST_FIRST_PAGE = 20;

export const LS_LP_SIZES = "pi-web-ui:lp-sizes";
export const DEFAULT_LP_WEIGHTS: LpWeights = { projects: 1, groups: 1, convs: 1, sessions: 1 };
export const LP_COLLAPSED_HEADER_PX = 32;
export const PLUGIN_STATUS_KEY = {
	running: "pluginRunStatusRunning",
	done: "pluginRunStatusDone",
	error: "pluginRunStatusError",
} as const;
export const LP_MIN_SECTION_PX = 72;

export function loadLpWeights(): LpWeights {
	try {
		return parseLpWeights(localStorage.getItem(LS_LP_SIZES), DEFAULT_LP_WEIGHTS);
	} catch {
		return { ...DEFAULT_LP_WEIGHTS };
	}
}
