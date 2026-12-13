import { memo, useEffect, useState, useCallback, useRef, useMemo, Fragment } from "react";
import { useFloatingPanel } from "../use-floating-panel";
import { useProjectTree } from "../features/sidebar/hooks/use-project-tree";
import { useSessionMenu } from "../features/sidebar/hooks/use-session-menu";
import { useScrollFlip } from "../features/sidebar/hooks/use-scroll-flip";
import { useProjectActions } from "../features/sidebar/hooks/use-project-actions";
import { useSidebarLayout } from "../features/sidebar/hooks/use-sidebar-layout";
import { ConversationRow } from "../features/sidebar/components/ConversationRow";
import { HistorySessionRow } from "../features/sidebar/components/HistoryRows";
import { ProjectsSection } from "../features/sidebar/components/ProjectsSection";
import {
	buildProjectTreeModel,
	buildRunningAll,
	buildRunningInfoBySession,
	countRunningSubagentDescendants,
	countScopeSubagents,
	finishedSubagentCountFor,
	type HistoryRunningInfo,
	type RowConv,
} from "../features/sidebar/project-tree";
import { DeviceGroupSection } from "./DeviceGroupSection";
import type { SessionSummary } from "../types";
import { useAppField, useEngineCapabilities } from "../app-globals";
import { useUnreadConversationKeys } from "../unread-conversations";
import { type LpSectionKey } from "../left-sections";
import { type ConvRowItem } from "../conv-groups";
import { useConversationOrderVersion } from "../conversation-order";
import { ProjectPicker } from "./ProjectPicker.js";
import { sessionLookupKeys } from "../session-identity";
import { isPinnedRowVisible, isRowUnread, rowInlineEntries, type LeftPanelProps } from "../features/sidebar/model";
import { useCollapsedSubagents } from "../features/sidebar/hooks/use-collapsed-state";
import { HandoffMenu, type HandoffRequest } from "../features/sidebar/components/HandoffMenu";

export { isPinnedRowVisible };
export type { LeftPanelProps };

export const LeftPanel = memo(function LeftPanel({
	sessionFile,
	conversations,
	elsewhere,
	sessions,
	projects,
	activeConversationId,
	sharedConversationOwner,
	activeGroupId,
	activeBotId,
	projectSessions,
	projectSessionsHasMore,
	projectSessionsPartial,
	engine,
	connectionEpoch,
	panelSend,
	active,
	collapsible,
	onToggleCollapse,
	pathCompletions,
	uiContextSession,
	quickAskReferenceMenus = true,
	botDraftPrompt,
	botDraftDefaultPrompt,
	uiLeftSessions,
	uiContextProject,
	uiProjectsActions,
	uiLeftProject,
	uiRunningActions,
	uiHistoryActions,
	uiSections,
	renderPluginSectionBody,
	uiPluginRunning,
	onPluginRunningAction,
	uiLeftRunning,
	uiLeftHistory,
	onUiAction,
	presetNames,
	transition,
	onOpenSandboxModal,
	onCreateCli,
}: LeftPanelProps) {
	const capabilities = useEngineCapabilities();
	// 未读的单一来源：store 自己（`useSyncExternalStore`）。不再接受外部整份覆盖，
	// 否则「未读谁说了算」就有两个答案（App 曾把同一份 store 再转发一次）。
	const effectiveUnreadKeys = useUnreadConversationKeys();

	const checkUnread = useCallback(
		(keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) =>
			isRowUnread(effectiveUnreadKeys, keys),
		[effectiveUnreadKeys],
	);

	const currentFile = sessionFile;
	const ready = useAppField("ready");
	const tabs = useAppField("tabs");
	const status = useAppField("status");
	const cwd = useAppField("cwd");
	const workspaceRoots = useAppField("workspaceRoots");
	const currentCwd = cwd;
	const orderVersion = useConversationOrderVersion();
	const [projectPickerOpen, setProjectPickerOpen] = useState(false);
	const [projectPickerInitialTab, setProjectPickerInitialTab] = useState<"local" | "remote" | undefined>(undefined);
	const [confirmDel, setConfirmDel] = useState<string | null>(null);
	const [removedProjectsVersion, setRemovedProjectsVersion] = useState(0);
	const [confirmTakeover, setConfirmTakeover] = useState<string | null>(null);
	const [filterText, setFilterText] = useState("");
	const [searchOpen, setSearchOpen] = useState(false);
	const [envFilter, setEnvFilter] = useState<"all" | "local" | "remote">("all");
	const filterInputRef = useRef<HTMLInputElement | null>(null);
	const panelRef = useRef<HTMLElement>(null);
	const {
		renaming,
		setRenaming,
		renameDraft,
		setRenameDraft,
		renameOverrides,
		cancelRename,
		commitRename,
		collapseProjects,
		setCollapseGroups,
		hasGroupsSection,
		effectivePlan,
		effFlex,
		sashAfter,
		renderPluginRunning,
		renderPluginSection,
		newChatEngineOpen,
		setNewChatEngineOpen,
		newChatSplitRef,
		newChatEngineMenu,
		isEngineInstalled,
		triggerInstallEngine,
	} = useSidebarLayout({
		panelRef,
		uiSections,
		uiPluginRunning,
		onPluginRunningAction,
		renderPluginSectionBody,
		sessions,
		projectSessions,
		conversations,
		projects,
		panelSend,
	});
	const [collapsedSubagents, toggleSubagents] = useCollapsedSubagents();
	const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
	const workspaceMenuAnchor = useRef<HTMLButtonElement | null>(null);
	const workspaceMenu = useFloatingPanel({
		open: workspaceMenuOpen,
		anchor: workspaceMenuAnchor,
		onClose: () => setWorkspaceMenuOpen(false),
		side: "bottom",
		align: "right",
	});

	const projectScrollRef = useRef<HTMLDivElement | null>(null);
	const everExpandedRef = useRef<Set<string>>(new Set());
	useScrollFlip(projectScrollRef, ready);

	const {
		effectiveProjects,
		moveProject,
		dragProject,
		setDragProject,
		dropHint,
		setDropHint,
		expandedProjects,
		setExpandedProjects,
		projectVisibleCounts,
		setProjectVisibleCounts,
		serverListLimit,
		requestSessions,
		loadingProjects,
		failedProjects,
		loadingMore,
		toggleProjectExpand,
	} = useProjectTree({
		projects,
		currentCwd,
		conversations,
		elsewhere,
		activeConversationId,
		removedProjectsVersion,
		panelSend,
		ready,
		status,
		engine,
		connectionEpoch,
		sessions,
		projectSessions,
		projectSessionsPartial,
	});

	// 交接给其它引擎：右键菜单只负责给锚点，悬浮菜单与确认都在 HandoffMenu 里。
	const [handoffReq, setHandoffReq] = useState<{
		conversationId: string;
		title: string;
		anchor: { x: number; y: number };
	} | null>(null);
	const requestHandoff = useCallback(
		(conversationId: string, anchor: { x: number; y: number }) => {
			const title = conversations.find((conv) => conv.id === conversationId)?.title ?? "";
			setHandoffReq({ conversationId, title, anchor });
		},
		[conversations],
	);
	const sendHandoff = useCallback(
		(request: HandoffRequest) => {
			panelSend({
				type: "handoff_conversation",
				id: request.conversationId,
				engine: request.engine,
				detailed: request.detailed,
			});
		},
		[panelSend],
	);

	const finishedSubagentCount = useCallback(
		(list: Parameters<typeof finishedSubagentCountFor>[0], scopeId?: string) =>
			finishedSubagentCountFor(list, activeConversationId, scopeId),
		[activeConversationId],
	);

	const { forceArmedRef, sessionMenuAvailable, showSessionMenu, renderInlineEntries, openSessionMenu } = useSessionMenu(
		{
			uiContextSession,
			quickAskReferenceMenus,
			conversations,
			sessions,
			elsewhere,
			finishedSubagentCount,
			conversationRefCapability: capabilities.conversationRef,
			panelSend,
			setConfirmDel,
			setRenameDraft,
			setRenaming,
			onUiAction,
			onHandoff: requestHandoff,
			sessionEngine: engine,
		},
	);

	const runningAll: RowConv[] = useMemo(() => buildRunningAll(conversations, elsewhere), [conversations, elsewhere]);

	const runningInfoBySession = useMemo(() => buildRunningInfoBySession(runningAll), [runningAll]);

	const getHistoryRunningInfo = useCallback(
		(s: SessionSummary): HistoryRunningInfo | undefined => {
			if (s.path.startsWith("conv:") && runningInfoBySession.has({ id: s.path })) {
				return runningInfoBySession.get({ id: s.path });
			}
			return runningInfoBySession.get(s, sessionLookupKeys(s));
		},
		[runningInfoBySession],
	);

	const projectTreeModel = useMemo(
		() =>
			buildProjectTreeModel({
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
			}),
		[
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
			orderVersion,
		],
	);
	const runningRowEntries = useMemo(
		() => rowInlineEntries(uiLeftSessions, uiLeftRunning, uiRunningActions),
		[uiLeftSessions, uiLeftRunning, uiRunningActions],
	);
	const historyRowEntries = useMemo(
		() => rowInlineEntries(uiLeftSessions, uiLeftHistory, uiHistoryActions),
		[uiLeftSessions, uiLeftHistory, uiHistoryActions],
	);

	useEffect(() => {
		if (!active || !ready || status !== "open") return;
		if (!cwd) return;
		panelSend({ type: "list_projects" });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, ready, status, cwd, panelSend]);

	const {
		displayName,
		projectDisplayName,
		parseProjectEnv,
		focusTreeItem,
		handleTreeKeyDown,
		openProjectMenu,
		delButton,
		sectionHeader,
		handleBlankDoubleClick,
	} = useProjectActions({
		effectiveProjects,
		expandedProjects,
		moveProject,
		toggleProjectExpand,
		renameOverrides,
		uiContextProject,
		panelSend,
		confirmDel,
		setConfirmDel,
		setRenameDraft,
		setRenaming,
	});

	const historyRowSharedProps = {
		currentFile,
		sharedConversationOwner,
		activeConversationId,
		transition,
		getHistoryRunningInfo,
		checkUnread,
		renameOverrides,
		renaming,
		setRenaming,
		renameDraft,
		setRenameDraft,
		commitRename,
		cancelRename,
		confirmDel,
		setConfirmDel,
		openSessionMenu,
		panelSend,
		delButton,
		renderInlineEntries,
		historyRowEntries,
	};

	const renderHistorySessionRow = (s: SessionSummary, _projectPath?: string) => (
		<HistorySessionRow key={s.path} session={s} {...historyRowSharedProps} />
	);

	const renderSingleConvRow = (item: ConvRowItem, projectPath?: string) => (
		<ConversationRow
			key={item.c.id}
			item={item}
			projectPath={projectPath}
			conversations={conversations}
			sharedConversationOwner={sharedConversationOwner}
			activeConversationId={activeConversationId}
			checkUnread={checkUnread}
			confirmTakeover={confirmTakeover}
			setConfirmTakeover={setConfirmTakeover}
			confirmDel={confirmDel}
			setConfirmDel={setConfirmDel}
			openSessionMenu={openSessionMenu}
			showSessionMenu={showSessionMenu}
			sessionMenuAvailable={sessionMenuAvailable}
			forceArmedRef={forceArmedRef}
			panelSend={panelSend}
			toggleSubagents={toggleSubagents}
			presetNames={presetNames}
			delButton={delButton}
			renameOverrides={renameOverrides}
			renaming={renaming}
			setRenaming={setRenaming}
			renameDraft={renameDraft}
			setRenameDraft={setRenameDraft}
			commitRename={commitRename}
			cancelRename={cancelRename}
			finishedSubagentCount={finishedSubagentCount}
			countRunningSubagentDescendants={countRunningSubagentDescendants}
			countScopeSubagents={countScopeSubagents}
			renderInlineEntries={renderInlineEntries}
			runningRowEntries={runningRowEntries}
		/>
	);

	const sectionNodes: Record<"projects" | "convs" | "sessions", React.ReactNode> = {
		projects: (
			<ProjectsSection
				hasGroupsSection={hasGroupsSection}
				uiSections={uiSections}
				active={active}
				activeGroupId={activeGroupId}
				activeBotId={activeBotId}
				cwd={cwd}
				currentCwd={currentCwd}
				botDraftPrompt={botDraftPrompt}
				botDraftDefaultPrompt={botDraftDefaultPrompt}
				collapseProjects={collapseProjects}
				effFlex={effFlex("projects")}
				newChatSplitRef={newChatSplitRef}
				panelSend={panelSend}
				engine={engine}
				newChatEngineOpen={newChatEngineOpen}
				setNewChatEngineOpen={setNewChatEngineOpen}
				isEngineInstalled={isEngineInstalled}
				newChatEngineMenu={newChatEngineMenu}
				onCreateCli={onCreateCli}
				triggerInstallEngine={triggerInstallEngine}
				searchOpen={searchOpen}
				setSearchOpen={setSearchOpen}
				filterText={filterText}
				setFilterText={setFilterText}
				filterInputRef={filterInputRef}
				workspaceMenuAnchor={workspaceMenuAnchor}
				workspaceMenuOpen={workspaceMenuOpen}
				setWorkspaceMenuOpen={setWorkspaceMenuOpen}
				workspaceMenu={workspaceMenu}
				uiProjectsActions={uiProjectsActions}
				renderInlineEntries={renderInlineEntries}
				collapsible={collapsible}
				onToggleCollapse={onToggleCollapse}
				tabs={tabs}
				setProjectPickerInitialTab={setProjectPickerInitialTab}
				setProjectPickerOpen={setProjectPickerOpen}
				onOpenSandboxModal={onOpenSandboxModal}
				effectiveProjects={effectiveProjects}
				projectScrollRef={projectScrollRef}
				handleBlankDoubleClick={handleBlankDoubleClick}
				handleTreeKeyDown={handleTreeKeyDown}
				focusTreeItem={focusTreeItem}
				parseProjectEnv={parseProjectEnv}
				projectDisplayName={projectDisplayName}
				envFilter={envFilter}
				setEnvFilter={setEnvFilter}
				transition={transition}
				projectTreeModel={projectTreeModel}
				renameOverrides={renameOverrides}
				displayName={displayName}
				everExpandedRef={everExpandedRef}
				dropHint={dropHint}
				setDropHint={setDropHint}
				dragProject={dragProject}
				setDragProject={setDragProject}
				moveProject={moveProject}
				setConfirmDel={setConfirmDel}
				confirmDel={confirmDel}
				openProjectMenu={openProjectMenu}
				setExpandedProjects={setExpandedProjects}
				toggleProjectExpand={toggleProjectExpand}
				renaming={renaming}
				setRenaming={setRenaming}
				renameDraft={renameDraft}
				setRenameDraft={setRenameDraft}
				commitRename={commitRename}
				cancelRename={cancelRename}
				setRemovedProjectsVersion={setRemovedProjectsVersion}
				uiLeftProject={uiLeftProject}
				renderSingleConvRow={renderSingleConvRow}
				renderHistorySessionRow={renderHistorySessionRow}
				failedProjects={failedProjects}
				ready={ready}
				status={status}
				requestSessions={requestSessions}
				serverListLimit={serverListLimit}
				loadingMore={loadingMore}
				setProjectVisibleCounts={setProjectVisibleCounts}
				renderPluginRunning={renderPluginRunning}
			/>
		),
		convs: null,
		sessions: null,
	};

	const renderSection = (key: LpSectionKey): React.ReactNode => {
		if (key === "groups") {
			return (
				<DeviceGroupSection
					entry={uiSections?.find((entry) => entry.id === "host:lp-groups")}
					active={active}
					selectedRoomId={activeGroupId}
					flex={effFlex("groups")}
					onCollapsedChange={setCollapseGroups}
				/>
			);
		}
		return key === "projects" || key === "convs" || key === "sessions"
			? sectionNodes[key]
			: renderPluginSection(key, sectionHeader);
	};

	return (
		<aside ref={panelRef as React.RefObject<HTMLDivElement>} className="panel panel-left lp-panel">
			{effectivePlan.map(({ key }) => (
				<Fragment key={key}>
					{renderSection(key)}
					{sashAfter.get(key) ?? null}
				</Fragment>
			))}
			{handoffReq ? (
				<HandoffMenu
					anchor={handoffReq.anchor}
					conversationId={handoffReq.conversationId}
					conversationTitle={handoffReq.title}
					currentEngine={engine ?? ""}
					lang={typeof document !== "undefined" && document.documentElement.lang === "en" ? "en" : "zh"}
					onSend={sendHandoff}
					onClose={() => setHandoffReq(null)}
				/>
			) : null}
			<ProjectPicker
				open={projectPickerOpen}
				initialTab={projectPickerInitialTab}
				currentCwd={currentCwd}
				pathCompletions={pathCompletions ?? []}
				workspaceRoots={workspaceRoots}
				onClose={() => setProjectPickerOpen(false)}
				onSelectDirectory={(path, name) => panelSend({ type: "set_cwd", path, ...(name ? { name } : {}) })}
				onCreateProject={(path, name) =>
					panelSend({ type: "make_dir", path, setAsCwd: true, ...(name ? { name } : {}) })
				}
			/>
		</aside>
	);
});
