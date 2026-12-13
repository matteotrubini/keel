import { buildConversationRows, groupConversations, type ConvRowItem } from "../../conv-groups";
import { conversationOrder, conversationOrderScope } from "../../conversation-order";
import { nativeCliRowState } from "../../native-cli";
import { SessionIdentityIndex, sessionIdentityKeys, sessionLookupKeys } from "../../session-identity";
import type { ConversationSummary, ElsewhereRunning, ProjectSummary, SessionSummary } from "../../types";
import { isSessionMatchingProject, normalizeSessionPathKey } from "../../use-chat";
import { conversationRowKind } from "../../../../server/core/runtime/conversation-rows";
import { SESSION_ROWS_DEFAULT } from "./model";

export type RowConv = ConversationSummary & {
	elsewhere?: boolean;
	owner?: string;
	convId?: string;
	hasQuestion?: boolean;
	pseudo?: boolean;
	independent?: boolean;
	ownerOffline?: boolean;
};

export interface HistoryRunningInfo {
	conv: RowConv;
	isStreaming: boolean;
	/** 排队 / 收尾中：有人在干活，但没有可显示的输出（角标是「运行」，不是「输出」）。 */
	completionPending: boolean;
	hasQuestion: boolean;
	hasError: boolean;
	error?: string;
}

export type ProjectBlockDraft =
	| { kind: "conversation"; target: ConversationSummary; rows: ConvRowItem[] }
	| { kind: "session"; target: SessionSummary };

/** 已排好序、带稳定 key 的块（`key` 来自排序单源，React 列表与动画都认它）。 */
export type ProjectTreeBlock = ProjectBlockDraft & { key: number };

export interface ProjectTreeEntry {
	serverHasMore: boolean;
	p: ProjectSummary;
	pNorm: string;
	active: boolean;
	isCollapsed: boolean;
	isLoadingSessions: boolean;
	pRunningRows: ConvRowItem[];
	idleSessions: SessionSummary[];
	orderedBlocks: ProjectTreeBlock[];
	maxVisible: number;
	hasMore: boolean;
	actuallyRunningCount: number;
	unreadCount: number;
}

type UnreadProbe = { id?: string; sessionId?: string; sessionFile?: string; path?: string };
type CheckUnread = (keys: UnreadProbe) => boolean;

function isSubagentInScope(
	byId: Map<string, ConversationSummary>,
	c: ConversationSummary,
	scopeId: string,
	includeSelf: boolean,
): boolean {
	if (c.id === scopeId) return includeSelf && (byId.get(scopeId)?.isSubagent ?? false);
	let cur: ConversationSummary | undefined = c;
	const seen = new Set<string>();
	while (cur?.parentId) {
		if (cur.parentId === scopeId) return true;
		if (seen.has(cur.parentId)) return false;
		seen.add(cur.parentId);
		cur = byId.get(cur.parentId);
		if (!cur) return false;
	}
	return false;
}

export function finishedSubagentCountFor(
	list: ConversationSummary[],
	activeConversationId: string,
	scopeId?: string,
): number {
	if (!scopeId) return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter(
		(c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId && isSubagentInScope(byId, c, scopeId, true),
	).length;
}

export function countScopeSubagents(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return list.filter((c) => c.isSubagent).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter((c) => c.isSubagent && isSubagentInScope(byId, c, scopeId, true)).length;
}

export function countRunningSubagentDescendants(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return 0;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter((c) => c.isSubagent && c.isStreaming && isSubagentInScope(byId, c, scopeId, false)).length;
}

export function buildRunningAll(conversations: ConversationSummary[], elsewhere: ElsewhereRunning[]): RowConv[] {
	// 跨端去重只认**跨端也成立**的键（`file:` / 从规范文件名推导的 `sid:`）：`conv:` 是持有方
	// 内部编号，不同客户端会撞号，拿它去重会误吞别人的行。归一化走 `session-identity` 单源：
	// 以前用原始字符串比 `sessionFile`，大小写/反斜杠不同就重复一行。
	const localIdentities = new Set<string>();
	const localCwdTitles = new Set<string>();
	for (const c of conversations) {
		for (const key of sessionIdentityKeys(c)) {
			if (key.startsWith("file:") || key.startsWith("sid:")) localIdentities.add(key);
		}
		localCwdTitles.add(`${normalizeSessionPathKey(c.cwd)}\0${c.title}`);
	}

	const filteredElsewhere: RowConv[] = [];
	const seenKeys = new Set<string>();

	for (const w of elsewhere) {
		if (!w.convId && w.independent !== false) {
			// 没有 `convId` 的旧客户端 / 守护进程行：只能靠转录身份，其次才是「同项目同名」的兜底。
			const identity = w.sessionFile ? sessionIdentityKeys({ sessionFile: w.sessionFile }) : [];
			if (identity.some((key) => localIdentities.has(key))) continue;
			if (localCwdTitles.has(`${normalizeSessionPathKey(w.cwd)}\0${w.title}`)) continue;
		}

		const key = w.convId
			? `conv:${w.owner}:${w.convId}`
			: w.sessionFile
				? `file:${normalizeSessionPathKey(w.sessionFile)}`
				: `title:${normalizeSessionPathKey(w.cwd)}\0${w.title}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);

		const fileKey = w.sessionFile ? normalizeSessionPathKey(w.sessionFile) : undefined;
		const cwdKey = normalizeSessionPathKey(w.cwd);
		const rowId =
			w.convId && w.owner
				? `elsewhere:${w.owner}:${w.convId}`
				: fileKey
					? `elsewhere:${w.owner}:${cwdKey}:${fileKey}`
					: `elsewhere:${cwdKey}:${w.title}${w.owner ? `:${w.owner}` : ""}`;
		const parentRowId = w.isSubagent && w.owner && w.parentId ? `elsewhere:${w.owner}:${w.parentId}` : undefined;

		filteredElsewhere.push({
			id: rowId,
			title: w.title,
			cwd: w.cwd,
			messageCount: 0,
			isStreaming: w.isStreaming,
			isSubagent: Boolean(w.isSubagent),
			...(parentRowId ? { parentId: parentRowId } : {}),
			elsewhere: true as const,
			pseudo: Boolean(w.pseudo),
			independent: w.independent,
			...(w.forked ? { forked: true as const } : {}),
			ownerOffline: Boolean(w.ownerOffline),
			sessionFile: w.sessionFile,
			...(w.owner && w.convId ? { owner: w.owner, convId: w.convId } : {}),
			...(w.hasQuestion ? { hasQuestion: true as const } : {}),
		});
	}

	const presentRowIds = new Set<string>(conversations.map((c) => c.id));
	for (const c of filteredElsewhere) presentRowIds.add(c.id);
	const keptElsewhere = filteredElsewhere.filter(
		(c) => !c.isSubagent || Boolean(c.parentId && presentRowIds.has(c.parentId)),
	);

	return [...conversations, ...keptElsewhere];
}

export function buildRunningInfoBySession(runningAll: RowConv[]): SessionIdentityIndex<HistoryRunningInfo> {
	const byId = new Map<string, RowConv>();
	const kids = new Map<string, RowConv[]>();
	for (const c of runningAll) {
		byId.set(c.id, c);
	}
	for (const c of runningAll) {
		if (c.parentId && byId.has(c.parentId)) {
			const arr = kids.get(c.parentId) ?? [];
			arr.push(c);
			kids.set(c.parentId, arr);
		}
	}

	const getDescendants = (id: string): RowConv[] => {
		const res: RowConv[] = [];
		const queue = [...(kids.get(id) ?? [])];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const item = queue.shift()!;
			if (visited.has(item.id)) continue;
			visited.add(item.id);
			res.push(item);
			const sub = kids.get(item.id);
			if (sub) queue.push(...sub);
		}
		return res;
	};

	const index = new SessionIdentityIndex<HistoryRunningInfo>();

	for (const c of runningAll) {
		const descendants = getDescendants(c.id);
		// 输出与「排队/收尾」是两种事实，必须分开给：折进 `isStreaming` 后，同一份会话在
		// 运行行（`running`）与历史行（`streaming`）会显示不同的角标（行状态判定单源见 `row-status.ts`）。
		const hasStreaming = descendants.some((d) => d.isStreaming);
		const hasPending = descendants.some((d) => d.completionPending);
		const hasQuestion = descendants.some((d) => Boolean(d.hasQuestion));
		const hasError = descendants.some((d) => Boolean(d.error));

		const isStreaming = Boolean(c.isStreaming || hasStreaming);
		const completionPending = Boolean(c.completionPending || hasPending);
		const question = Boolean(c.hasQuestion || hasQuestion);
		const err = Boolean(c.error || hasError);

		const info: HistoryRunningInfo = {
			conv: c,
			isStreaming,
			completionPending,
			hasQuestion: question,
			hasError: err,
			error: c.errorInfo?.summary ?? c.error,
		};

		index.add(c, info, sessionLookupKeys(c));
	}

	return index;
}

export interface ProjectRowSource {
	p: ProjectSummary;
	pNorm: string;
	/** 本项目从 `conversations` 通道拿到的那一批（已按 cwd 分组）。 */
	pConvsAll: RowConv[];
	/** 本项目的历史会话：`projectSessions[pNorm]`，活动项目可回落到全局 `sessions`。 */
	pRawSessions: SessionSummary[];
	orderScope: string;
	/** 磁盘上真的有这条历史行（旧服务端的 `hasHistoryRow` 事实来源）。 */
	hasDiskRow: (c: RowConv) => boolean;
	/** 有子行的父身份：父行必须留着（否则子代理行成孤儿）。 */
	isSubagentParent: (id: string) => boolean;
	/** 跨项目共享的「已被某一行代表」索引：只防服务端把同一份转录放进两个项目。 */
	claimed: SessionIdentityIndex<true>;
	collapsedSubagents: Set<string>;
}

export interface ProjectRowSets {
	openRowConvs: RowConv[];
	pRunningRows: ConvRowItem[];
	idleSessions: SessionSummary[];
}

/**
 * 行归属：有引擎的 `rowKind` 就听它的（它知道「真发过哪些历史行」）；
 * 旧服务端没有这个字段时，用**同一个** `conversationRowKind` 规则自己算，唯一需要
 * 客户端补的事实是「这份转录已经由历史行代表」——取「手上有没有这条历史行」。
 * 两条路都只决定 `hasHistoryRow` 这一个输入，归属仍然只有一个函数裁定，并且都 fail-open
 * （宁可多一行，也不让对话凭空消失——历史帧没到 / 失败时不能把行藏起来）。
 * 删除条件：移动端/桌面端与服务器最低支持版本都发过带 `rowKind` 的版本。
 */
function ownsOpenRow(source: ProjectRowSource, c: RowConv): boolean {
	if (c.elsewhere) return true;
	if (c.rowKind !== undefined) return c.rowKind !== "history";
	return (
		conversationRowKind({
			isStreaming: c.isStreaming,
			completionPending: c.completionPending,
			hasQuestion: Boolean(c.hasQuestion),
			isSubagent: c.isSubagent,
			pinned: c.pinned,
			isEphemeral: c.isEphemeral,
			nativeCli: c.nativeCli,
			hasHistoryRow: source.hasDiskRow(c),
			forceOpen: source.isSubagentParent(c.id),
		}) !== "history"
	);
}

/**
 * 一个项目的行集合：谁出运行行、谁出历史行、各自按什么顺序。
 * 只读传入的事实 + 排序单源；唯一写的是 `source.claimed`（跨项目去重账）。
 */
export function resolveProjectRows(source: ProjectRowSource): ProjectRowSets {
	// 排序账本由调用方在「已知这是本项目的权威列表」时 observe（预热/缓存帧不算），这里只排。
	const orderedConvs = conversationOrder.sort(source.orderScope, source.pConvsAll, (c) => c, false);
	const openRowConvs = orderedConvs.filter((c) => ownsOpenRow(source, c));
	const pRunningRows = buildConversationRows(openRowConvs, source.collapsedSubagents);

	// 一次建索引（O(m)）：行渲染只查表，不再逐行对 `sessions` 做 `find()`（那是 O(n·m)，
	// 而且会另写一套身份比较）。口径与左栏去重同一份（`session-identity`）。
	const sessionByIdentity = new SessionIdentityIndex<SessionSummary>();
	for (const session of source.pRawSessions) sessionByIdentity.add(session, session);
	for (const row of pRunningRows) {
		const matched = sessionByIdentity.get(row.c);
		if (!matched) continue;
		row.matchedModified = matched.modified;
		if (matched.parentSessionPath) row.parentSessionPath = matched.parentSessionPath;
	}

	for (const c of openRowConvs) source.claimed.add(c, true);

	const idleSessions = conversationOrder.sort(
		source.orderScope,
		source.pRawSessions.filter((s) => {
			if (!isSessionMatchingProject(s, source.p.path)) return false;
			if (source.claimed.has(s)) return false;
			source.claimed.add(s, true);
			return true;
		}),
		(session) => session,
		false,
	);

	return { openRowConvs, pRunningRows, idleSessions };
}

/** 行 → 块：子代理行跟着父块（深度 > 0 且上一块是对话块），随后按时间单源排序并取稳定 key。 */
export function buildProjectBlocks(
	rows: ConvRowItem[],
	idleSessions: SessionSummary[],
	orderScope: string,
): ProjectTreeBlock[] {
	const drafts: ProjectBlockDraft[] = [];
	for (const row of rows) {
		const previous = drafts.at(-1);
		if (row.depth > 0 && previous?.kind === "conversation") previous.rows.push(row);
		else drafts.push({ kind: "conversation", target: row.c, rows: [row] });
	}
	for (const session of idleSessions) drafts.push({ kind: "session", target: session });
	return conversationOrder
		.sort(orderScope, drafts, (block) => block.target, false)
		.map((block) => ({ ...block, key: conversationOrder.key(orderScope, block.target) }));
}

/** 项目头部的两个计数：真的在跑的有几条、未读有几条（未读与「在跑」互斥）。 */
export function countProjectActivity(input: {
	rows: ConvRowItem[];
	openRowConvs: RowConv[];
	idleSessions: SessionSummary[];
	checkUnread: CheckUnread;
}): { actuallyRunning: number; unread: number } {
	const actuallyRunning = input.rows.filter(
		(r) =>
			r.c.isStreaming ||
			r.hasStreaming ||
			r.c.hasQuestion ||
			r.hasQuestion ||
			r.c.completionPending ||
			Boolean(r.c.nativeCli && nativeCliRowState(r.c.nativeCli, r.c.error) === "busy"),
	).length;
	const unreadRunning = input.openRowConvs.filter(
		(c) =>
			!c.isStreaming &&
			!c.completionPending &&
			input.checkUnread({ id: c.id, sessionId: c.sessionId, sessionFile: c.sessionFile }),
	).length;
	const unreadHistory = input.idleSessions.filter((s) =>
		input.checkUnread({ sessionId: s.sessionId, sessionFile: s.path, path: s.path }),
	).length;
	return { actuallyRunning, unread: unreadRunning + unreadHistory };
}

/**
 * 左栏项目树的组装：分组 → 每项目行集合 → 块 → 计数 → 分页。
 * 具体规则都在上面三个单源里；这里只负责把「一个项目的输入」串起来，不做任何判定。
 */
export function buildProjectTreeModel({
	effectiveProjects,
	currentCwd,
	runningAll,
	expandedProjects,
	projectSessions,
	sessions,
	loadingProjects,
	activeConversationId,
	collapsedSubagents,
	checkUnread,
	projectVisibleCounts,
	projectSessionsHasMore,
	ready,
}: {
	effectiveProjects: ProjectSummary[];
	currentCwd: string;
	runningAll: RowConv[];
	expandedProjects: Set<string>;
	projectSessions?: Record<string, SessionSummary[]>;
	sessions: SessionSummary[];
	loadingProjects: ReadonlySet<string>;
	activeConversationId: string;
	collapsedSubagents: Set<string>;
	checkUnread: CheckUnread;
	projectVisibleCounts: Record<string, number>;
	projectSessionsHasMore?: Record<string, boolean>;
	ready: boolean;
}): ProjectTreeEntry[] {
	const curNorm = normalizeSessionPathKey(currentCwd);
	const convsByProject = new Map<string, RowConv[]>();
	const parentIds = new Set<string>();
	for (const group of groupConversations(runningAll, currentCwd, activeConversationId)) {
		const key = normalizeSessionPathKey(group.cwd);
		const prev = convsByProject.get(key);
		convsByProject.set(key, prev ? [...prev, ...group.convs] : group.convs);
	}
	for (const c of runningAll) if (c.parentId) parentIds.add(c.parentId);
	const claimed = new SessionIdentityIndex<true>();

	return effectiveProjects.map((p) => {
		const pNorm = normalizeSessionPathKey(p.path);
		const active = pNorm === curNorm;
		const isCollapsed = !expandedProjects.has(pNorm);
		const pStateSessions = projectSessions?.[pNorm];
		// 归属只认「本项目的那一份」。以前这里还有一个 `isSessionMatchingProject(sessions[0], p.path)`
		// 的启发式：拿全局 `sessions` 的**首元素**代表整份列表，而该判据对「cwd 缺失 / 裸 token 路径」
		// 是 fail-open（无法判定就先留着）——它当成员判据用就是「每个项目都认领同一批会话」，
		// 再叠上跨项目共享的 `claimed`（遍历顺序即胜者），行就串项目。
		const pRawSessions = pStateSessions ?? (active ? sessions : []);
		// 磁盘索引**惰性**建：新引擎的每一行都带 `rowKind`，根本读不到这个事实，
		// 而它是一次 O(m) 的身份键计算（大项目上千条）——每次渲染都建，热路径就白白多一轮。
		let diskIndex: SessionIdentityIndex<true> | null = null;
		const hasDiskRow = (c: RowConv): boolean => {
			if (!diskIndex) {
				diskIndex = new SessionIdentityIndex<true>();
				for (const s of pRawSessions) diskIndex.add(s, true);
			}
			return diskIndex.has(c);
		};
		const source: ProjectRowSource = {
			p,
			pNorm,
			pConvsAll: convsByProject.get(pNorm) ?? [],
			pRawSessions,
			orderScope: conversationOrderScope("all", p.path),
			hasDiskRow,
			isSubagentParent: (id) => parentIds.has(id),
			claimed,
			collapsedSubagents,
		};
		// 初始化时机：拿到「本项目的权威列表」之后（`projectSessions` 还没有这一项，说明这一帧是预热/缓存）。
		conversationOrder.observe(
			source.orderScope,
			[...source.pConvsAll, ...pRawSessions],
			Boolean(ready && (!projectSessions || pNorm in projectSessions)),
		);

		const { openRowConvs, pRunningRows, idleSessions } = resolveProjectRows(source);
		const { actuallyRunning, unread } = countProjectActivity({
			rows: pRunningRows,
			openRowConvs,
			idleSessions,
			checkUnread,
		});
		const serverHasMore = Boolean(projectSessionsHasMore?.[pNorm]);
		const maxVisible = projectVisibleCounts[pNorm] ?? SESSION_ROWS_DEFAULT;

		return {
			serverHasMore,
			p,
			pNorm,
			active,
			isCollapsed,
			isLoadingSessions: pStateSessions === undefined && loadingProjects.has(pNorm) && pRawSessions.length === 0,
			pRunningRows,
			idleSessions,
			orderedBlocks: buildProjectBlocks(pRunningRows, idleSessions, source.orderScope),
			maxVisible,
			hasMore: !isCollapsed && (idleSessions.length > maxVisible || serverHasMore),
			actuallyRunningCount: actuallyRunning,
			unreadCount: unread,
		};
	});
}
