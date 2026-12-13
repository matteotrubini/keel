import {
	Fragment,
	type Dispatch,
	type KeyboardEvent,
	type MouseEvent,
	type MutableRefObject,
	type ReactNode,
	type RefObject,
	type SetStateAction,
	useEffect,
	useState,
} from "react";
import { createPortal } from "react-dom";
import {
	FiCheck,
	FiChevronDown,
	FiChevronLeft,
	FiDownload,
	FiEdit2,
	FiFolder,
	FiHardDrive,
	FiMessageSquare,
	FiPlus,
	FiSearch,
	FiServer,
	FiTerminal,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { LuFlaskConical, LuFolder, LuFolderOpen } from "react-icons/lu";
import { ENGINE_CATALOG } from "../../../../../server/core/runtime/engine-catalog";
import { appSend } from "../../../app-globals";
import { AGENTS_SECTION_ENTRY_ID, isAgentsSectionShown } from "../../../left-sections";
import { AgentBotsSection } from "../../../components/AgentBotsSection";
import { DeviceGroupSection } from "../../../components/DeviceGroupSection";
import { SUPPORTED_ENGINES } from "../../../components/EnginePicker";
import { HalfRingSpinner } from "../../../components/HalfRingSpinner";
import { ImportConversationsModal } from "../../../components/ImportConversationsModal";
import { focusComposer } from "../../../composer-bridge";
import { deleteCustomCli, fetchCustomClis } from "../../../custom-clis";
import type { ConvRowItem } from "../../../conv-groups";
import { useT } from "../../../i18n";
import { loadProjectClickSwitch } from "../../../project-click-settings";
import type { EngineId, NativeCliConfig, ProjectSummary, SavedCustomCli, SessionSummary } from "../../../types";
import type { UiSlotEntry } from "../../../ui-slots";
import { useUiEntryMenu } from "../../../ui-entry-menu";
import {
	clearCachedProject,
	clearLastCwdIfMatches,
	markProjectRemoved,
	normalizeSessionPathKey,
	type WorkspaceTransitionState,
} from "../../../use-chat";
import {
	formatModified,
	isPinnedRowVisible,
	LP_KEEP_MOUNTED_PROJECTS,
	SESSION_LIST_FIRST_PAGE,
	SESSION_ROWS_STEP,
} from "../model";
import type { ProjectTreeEntry } from "../project-tree";
import { EngineGlyph } from "./RowWidgets";

export interface ProjectsSectionProps {
	hasGroupsSection: boolean;
	uiSections?: UiSlotEntry[];
	active: boolean;
	activeGroupId?: string | null;
	activeBotId?: string | null;
	cwd: string;
	currentCwd: string;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	collapseProjects: boolean;
	effFlex: number;
	newChatSplitRef: RefObject<HTMLDivElement | null>;
	panelSend: (
		msg:
			| { type: "new_chat"; cwd?: string; engine?: EngineId }
			| { type: "new_cli_chat"; config: NativeCliConfig; cwd?: string }
			| { type: "set_cwd"; path: string; name?: string }
			| { type: "remove_project"; path: string }
			| { type: "destroy_sandbox"; path: string },
	) => boolean;
	engine?: string;
	newChatEngineOpen: boolean;
	setNewChatEngineOpen: Dispatch<SetStateAction<boolean>>;
	isEngineInstalled: (id: string) => boolean;
	newChatEngineMenu: { panelRef: RefObject<HTMLDivElement | null>; style: React.CSSProperties };
	onCreateCli?: (cwd?: string) => void;
	triggerInstallEngine: (badge: string, installCommand?: string) => void;
	searchOpen: boolean;
	setSearchOpen: Dispatch<SetStateAction<boolean>>;
	filterText: string;
	setFilterText: Dispatch<SetStateAction<string>>;
	filterInputRef: RefObject<HTMLInputElement | null>;
	workspaceMenuAnchor: RefObject<HTMLButtonElement | null>;
	workspaceMenuOpen: boolean;
	setWorkspaceMenuOpen: Dispatch<SetStateAction<boolean>>;
	workspaceMenu: { panelRef: RefObject<HTMLDivElement | null>; style: React.CSSProperties };
	uiProjectsActions?: UiSlotEntry[];
	renderInlineEntries: (
		rows: UiSlotEntry[] | undefined,
		wrapClass: string,
		target?: { id: string; kind?: string; label?: string },
	) => ReactNode;
	collapsible?: boolean;
	onToggleCollapse?: () => void;
	tabs: string[] | null | undefined;
	setProjectPickerInitialTab: Dispatch<SetStateAction<"local" | "remote" | undefined>>;
	setProjectPickerOpen: Dispatch<SetStateAction<boolean>>;
	onOpenSandboxModal?: () => void;
	effectiveProjects: ProjectSummary[];
	projectScrollRef: RefObject<HTMLDivElement | null>;
	handleBlankDoubleClick: (e: MouseEvent<HTMLDivElement>) => void;
	handleTreeKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
	focusTreeItem: (from: HTMLElement, delta: number | "first" | "last") => void;
	parseProjectEnv: (path: string, rawName: string) => { label: string; isRemote: boolean; envTag?: string };
	projectDisplayName: (project: { path: string; name?: string; sandbox?: { name: string } }) => string;
	envFilter: "all" | "local" | "remote";
	setEnvFilter: Dispatch<SetStateAction<"all" | "local" | "remote">>;
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress"> | null;
	projectTreeModel: ProjectTreeEntry[];
	renameOverrides: Record<string, string>;
	displayName: (s: SessionSummary) => string;
	everExpandedRef: MutableRefObject<Set<string>>;
	dropHint: { path: string; after: boolean } | null;
	setDropHint: Dispatch<SetStateAction<{ path: string; after: boolean } | null>>;
	dragProject: string | null;
	setDragProject: Dispatch<SetStateAction<string | null>>;
	moveProject: (fromPath: string, toPath: string, after: boolean) => void;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	confirmDel: string | null;
	openProjectMenu: (e: MouseEvent, project: ProjectSummary) => void;
	setExpandedProjects: Dispatch<SetStateAction<Set<string>>>;
	toggleProjectExpand: (projectPath: string) => void;
	renaming: string | null;
	setRenaming: Dispatch<SetStateAction<string | null>>;
	renameDraft: string;
	setRenameDraft: Dispatch<SetStateAction<string>>;
	commitRename: (key: string, msg: { type: "rename_project"; path: string }, id: string, prevTitle: string) => void;
	cancelRename: () => void;
	setRemovedProjectsVersion: Dispatch<SetStateAction<number>>;
	uiLeftProject?: UiSlotEntry[];
	renderSingleConvRow: (item: ConvRowItem, projectPath?: string) => ReactNode;
	renderHistorySessionRow: (s: SessionSummary, projectPath?: string) => ReactNode;
	failedProjects: ReadonlySet<string>;
	ready: boolean;
	status: "connecting" | "open" | "closed";
	requestSessions: (msg: { type: "list_sessions"; path?: string; limit?: number }) => boolean;
	serverListLimit: (projectPath: string) => number;
	loadingMore: ReadonlySet<string>;
	setProjectVisibleCounts: Dispatch<SetStateAction<Record<string, number>>>;
	renderPluginRunning: () => ReactNode;
}

export function ProjectsSection({
	hasGroupsSection,
	uiSections,
	active,
	activeGroupId,
	activeBotId,
	cwd,
	currentCwd,
	botDraftPrompt,
	botDraftDefaultPrompt,
	collapseProjects,
	effFlex,
	newChatSplitRef,
	panelSend,
	engine,
	newChatEngineOpen,
	setNewChatEngineOpen,
	isEngineInstalled,
	newChatEngineMenu,
	onCreateCli,
	triggerInstallEngine,
	searchOpen,
	setSearchOpen,
	filterText,
	setFilterText,
	filterInputRef,
	workspaceMenuAnchor,
	workspaceMenuOpen,
	setWorkspaceMenuOpen,
	workspaceMenu,
	uiProjectsActions,
	renderInlineEntries,
	collapsible,
	onToggleCollapse,
	tabs,
	setProjectPickerInitialTab,
	setProjectPickerOpen,
	onOpenSandboxModal,
	effectiveProjects,
	projectScrollRef,
	handleBlankDoubleClick,
	handleTreeKeyDown,
	focusTreeItem,
	parseProjectEnv,
	projectDisplayName,
	envFilter,
	setEnvFilter,
	transition,
	projectTreeModel,
	renameOverrides,
	displayName,
	everExpandedRef,
	dropHint,
	setDropHint,
	dragProject,
	setDragProject,
	moveProject,
	setConfirmDel,
	confirmDel,
	openProjectMenu,
	setExpandedProjects,
	toggleProjectExpand,
	renaming,
	setRenaming,
	renameDraft,
	setRenameDraft,
	commitRename,
	cancelRename,
	setRemovedProjectsVersion,
	uiLeftProject,
	renderSingleConvRow,
	renderHistorySessionRow,
	failedProjects,
	ready,
	status,
	requestSessions,
	serverListLimit,
	loadingMore,
	setProjectVisibleCounts,
	renderPluginRunning,
}: ProjectsSectionProps) {
	const t = useT();
	const openEntryMenu = useUiEntryMenu();
	// 「项目」标题行 = `host:lp-projects` 插槽条目：右键即隐藏整个项目分区。
	const projectsEntry = uiSections?.find((entry) => entry.id === "host:lp-projects");
	const [importOpen, setImportOpen] = useState(false);
	const [customClis, setCustomClis] = useState<SavedCustomCli[]>([]);

	// 「我的 CLI」清单是机器级配置（`/api/custom-clis`）：每次开下拉读一次，不在客户端缓存第二份。
	useEffect(() => {
		if (!newChatEngineOpen) return;
		const controller = new AbortController();
		void fetchCustomClis(controller.signal)
			.then((list) => {
				if (!controller.signal.aborted) setCustomClis(list);
			})
			.catch(() => {
				// 清单读失败不该拖掉整个下拉：当作还没有自定义 CLI。
			});
		return () => controller.abort();
	}, [newChatEngineOpen]);

	return (
		<>
			<div
				className={`lp-section panel-projects ${collapseProjects ? "collapsed" : ""}`}
				style={!collapseProjects ? { flex: `${effFlex} 1 0px` } : undefined}
			>
				<div
					className="lp-c-top-header"
					onContextMenu={projectsEntry ? (event) => openEntryMenu(event, projectsEntry) : undefined}
				>
					<div className="lp-new-chat-split" ref={newChatSplitRef}>
						<button
							type="button"
							className="lp-new-chat-primary"
							title={t("newChatInCurrentProjectTip")}
							onClick={() => {
								panelSend({ type: "new_chat" });
								focusComposer();
							}}
						>
							<FiPlus aria-hidden="true" />
							<span className="lp-new-chat-label">{t("newChatAction")}</span>
							<EngineGlyph engine={engine} className="lp-new-chat-engine-glyph" />
						</button>
						<button
							type="button"
							className="lp-new-chat-engine-btn"
							aria-haspopup="menu"
							aria-expanded={newChatEngineOpen}
							title={t("settingsEngineSection")}
							onClick={() =>
								setNewChatEngineOpen((v) => {
									const next = !v;
									if (next && SUPPORTED_ENGINES.some((item) => !isEngineInstalled(item.id))) {
										appSend({ type: "check_engines", force: true });
									}
									return next;
								})
							}
						>
							<FiChevronDown aria-hidden="true" />
						</button>
						{newChatEngineOpen &&
							createPortal(
								<div
									ref={newChatEngineMenu.panelRef}
									className="lp-new-chat-engine-menu"
									style={newChatEngineMenu.style}
									role="menu"
								>
									<div className="lp-new-chat-engine-head">{t("settingsEngineSection")}</div>
									{SUPPORTED_ENGINES.map((item) => {
										const installed = isEngineInstalled(item.id);
										const catalogEntry = ENGINE_CATALOG[item.id as keyof typeof ENGINE_CATALOG];
										const hasCli = Boolean(onCreateCli && catalogEntry?.cliCommand);
										const installCmd = item.installCommand ?? catalogEntry?.installCommand;
										const isCurrent = engine === item.id;
										const openChat = () => {
											setNewChatEngineOpen(false);
											if (!installed) {
												triggerInstallEngine(item.badge, installCmd);
												return;
											}
											panelSend({ type: "new_chat", engine: item.id as EngineId, cwd: currentCwd });
											focusComposer();
										};
										return (
											<div
												key={item.id}
												role="menuitem"
												tabIndex={0}
												className={`lp-new-chat-engine-row${isCurrent ? " active" : ""}${!installed ? " uninstalled" : ""}`}
												title={!installed ? t("engineInstallTip") : t(item.descKey)}
												onClick={openChat}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														openChat();
													}
												}}
											>
												<EngineGlyph engine={item.id} />
												<span className="lp-new-chat-engine-name">{t(item.titleKey)}</span>
												{!installed ? (
													<span className="lp-new-chat-engine-install-pill">{t("engineInstall")}</span>
												) : (
													<span className="lp-new-chat-engine-actions">
														{isCurrent && <FiCheck size={12} className="lp-new-chat-engine-check" aria-hidden="true" />}
														{hasCli && (
															<button
																type="button"
																className="lp-new-chat-cli-pill"
																title={`${catalogEntry.name} CLI`}
																onClick={(e) => {
																	e.stopPropagation();
																	setNewChatEngineOpen(false);
																	panelSend({
																		type: "new_cli_chat",
																		config: { preset: item.id as NativeCliConfig["preset"] },
																		cwd,
																	});
																}}
															>
																CLI
															</button>
														)}
													</span>
												)}
											</div>
										);
									})}
									{customClis.length > 0 && (
										<>
											<div className="lp-new-chat-engine-divider" role="separator" />
											<div className="lp-new-chat-engine-head">{t("customCliSection")}</div>
											{customClis.map((cli) => (
												<div
													key={cli.id}
													role="menuitem"
													tabIndex={0}
													className="lp-new-chat-engine-row lp-custom-cli-row"
													title={cli.executable}
													onClick={() => {
														setNewChatEngineOpen(false);
														panelSend({
															type: "new_cli_chat",
															config: { preset: "custom", executable: cli.executable, args: cli.args },
															cwd,
														});
													}}
													onKeyDown={(e) => {
														if (e.key !== "Enter" && e.key !== " ") return;
														e.preventDefault();
														setNewChatEngineOpen(false);
														panelSend({
															type: "new_cli_chat",
															config: { preset: "custom", executable: cli.executable, args: cli.args },
															cwd,
														});
													}}
												>
													<FiTerminal aria-hidden="true" />
													<span className="lp-new-chat-engine-name">{cli.name}</span>
													<span className="lp-new-chat-engine-actions">
														<button
															type="button"
															className="lp-custom-cli-delete"
															title={t("customCliDelete")}
															aria-label={t("customCliDelete")}
															onClick={(e) => {
																e.stopPropagation();
																void deleteCustomCli(cli.id)
																	.then((list) => setCustomClis(list))
																	.catch(() => {});
															}}
														>
															<FiTrash2 size={12} aria-hidden="true" />
														</button>
													</span>
												</div>
											))}
										</>
									)}
									{onCreateCli && (
										<>
											<div className="lp-new-chat-engine-divider" role="separator" />
											<button
												type="button"
												role="menuitem"
												className="lp-new-chat-engine-row lp-new-chat-engine-custom"
												onClick={() => {
													setNewChatEngineOpen(false);
													onCreateCli(cwd);
												}}
											>
												<FiTerminal size={12} className="lp-new-chat-custom-icon" aria-hidden="true" />
												<span className="lp-new-chat-engine-name">{t("nativeCliCreateCustom")}</span>
											</button>
										</>
									)}
									<div className="lp-new-chat-engine-divider" role="separator" />
									<button
										type="button"
										role="menuitem"
										className="lp-new-chat-engine-row lp-import-conv-row"
										title={t("conversationImport.actionTip")}
										onClick={() => {
											setNewChatEngineOpen(false);
											setImportOpen(true);
										}}
									>
										<FiDownload size={12} className="lp-new-chat-custom-icon" aria-hidden="true" />
										<span className="lp-new-chat-engine-name">{t("conversationImport.action")}</span>
									</button>
								</div>,
								document.body,
							)}
					</div>
					<button
						type="button"
						className={`lp-section-action lp-c-icon-btn${searchOpen || filterText ? " active" : ""}`}
						title={t("lpFilterPlaceholder")}
						aria-label={t("lpFilterPlaceholder")}
						onClick={() => {
							setSearchOpen((prev) => {
								const next = !prev;
								if (next) setTimeout(() => filterInputRef.current?.focus(), 0);
								else setFilterText("");
								return next;
							});
						}}
					>
						<FiSearch />
					</button>
					<div className="lp-section-actions">
						<button
							type="button"
							ref={workspaceMenuAnchor}
							className={`lp-section-action lp-project-action lp-c-icon-btn ${workspaceMenuOpen ? "active" : ""}`}
							title={workspaceMenuOpen ? undefined : t("openProject")}
							aria-label={t("openProject")}
							aria-expanded={workspaceMenuOpen}
							onClick={(e) => {
								e.stopPropagation();
								setWorkspaceMenuOpen((prev) => !prev);
							}}
						>
							<FiFolder />
						</button>
						{renderInlineEntries(uiProjectsActions, "lp-slot-section")}
					</div>
					{collapsible && onToggleCollapse && (
						<button
							type="button"
							className="lp-section-action lp-c-icon-btn"
							title={t("collapsePanel")}
							aria-label={t("collapsePanel")}
							onClick={onToggleCollapse}
						>
							<FiChevronLeft />
						</button>
					)}
					{workspaceMenuOpen &&
						createPortal(
							<div
								ref={workspaceMenu.panelRef}
								className="lp-workspace-menu"
								style={workspaceMenu.style}
								role="menu"
								onClick={(e) => e.stopPropagation()}
							>
								<button
									type="button"
									className="lp-workspace-menu-item lp-new-chat-btn"
									title={t("newChatInCurrentProjectTip")}
									onClick={() => {
										setWorkspaceMenuOpen(false);
										panelSend({ type: "new_chat" });
										focusComposer();
									}}
								>
									<FiMessageSquare style={{ fontSize: "var(--fs-13)" }} />
									<span>{t("newChatAction")}</span>
								</button>
								{onCreateCli && (!tabs || tabs.includes("terminal")) && (
									<button
										type="button"
										className="lp-workspace-menu-item lp-new-cli-btn"
										onClick={() => {
											setWorkspaceMenuOpen(false);
											onCreateCli(cwd);
										}}
									>
										<FiTerminal style={{ fontSize: "var(--fs-13)" }} />
										<span>{t("nativeCliCreateCustom")}</span>
									</button>
								)}
								<button
									type="button"
									className="lp-workspace-menu-item lp-manage-projects-btn"
									onClick={() => {
										setWorkspaceMenuOpen(false);
										setProjectPickerInitialTab("local");
										setProjectPickerOpen(true);
									}}
								>
									<FiHardDrive style={{ fontSize: "var(--fs-13)" }} />
									<span>{t("openLocalProject")}</span>
								</button>
								<button
									type="button"
									className="lp-workspace-menu-item lp-manage-projects-btn"
									onClick={() => {
										setWorkspaceMenuOpen(false);
										setProjectPickerInitialTab("remote");
										setProjectPickerOpen(true);
									}}
								>
									<FiServer style={{ fontSize: "var(--fs-13)" }} />
									<span>{t("openRemoteProject")}</span>
								</button>
								{onOpenSandboxModal && (
									<button
										type="button"
										className="lp-workspace-menu-item"
										onClick={() => {
											setWorkspaceMenuOpen(false);
											onOpenSandboxModal();
										}}
									>
										<LuFlaskConical style={{ fontSize: "var(--fs-13)" }} />
										<span>{t("sandboxNewShort")}</span>
									</button>
								)}
							</div>,
							document.body,
						)}
				</div>
				{!collapseProjects && effectiveProjects.length > 0 && (
					<div
						className="lp-section-body projects-scroll"
						ref={projectScrollRef}
						onDoubleClick={handleBlankDoubleClick}
						role="tree"
						aria-label={t("lpProjectsTree")}
						onKeyDown={handleTreeKeyDown}
					>
						{(searchOpen || filterText) && (
							<div className="lp-filter">
								<FiSearch aria-hidden="true" />
								<input
									ref={filterInputRef}
									type="search"
									value={filterText}
									placeholder={t("lpFilterPlaceholder")}
									aria-label={t("lpFilterPlaceholder")}
									onChange={(e) => setFilterText(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Escape") {
											e.stopPropagation();
											if (filterText) setFilterText("");
											else setSearchOpen(false);
										} else if (e.key === "ArrowDown") {
											e.preventDefault();
											focusTreeItem(e.currentTarget, 1);
										}
									}}
								/>
								{filterText && (
									<button
										type="button"
										className="lp-filter-clear"
										title={t("lpFilterClear")}
										aria-label={t("lpFilterClear")}
										onClick={() => setFilterText("")}
									>
										<FiX />
									</button>
								)}
							</div>
						)}
						{effectiveProjects.some((p) => parseProjectEnv(p.path, projectDisplayName(p)).isRemote) && (
							<div className="lp-env-pills" role="tablist" aria-label={t("lpProjectsTree")}>
								{(["all", "local", "remote"] as const).map((mode) => (
									<button
										key={mode}
										type="button"
										role="tab"
										aria-selected={envFilter === mode}
										className={`lp-env-pill${envFilter === mode ? " active" : ""}`}
										onClick={() => setEnvFilter(mode)}
									>
										{mode === "all" ? t("lpEnvAll") : mode === "local" ? t("lpEnvLocal") : t("lpEnvRemote")}
									</button>
								))}
							</div>
						)}
						{(() => {
							const transitionCwdNorm = transition?.kind === "cwd" ? normalizeSessionPathKey(transition.target) : null;
							const q = filterText.trim().toLowerCase();
							const views = projectTreeModel.map((m) => {
								const rawName = projectDisplayName(m.p);
								const envInfo = parseProjectEnv(m.p.path, rawName);
								if (envFilter === "local" && envInfo.isRemote) return null;
								if (envFilter === "remote" && !envInfo.isRemote) return null;
								const visibleIdle = new Set([
									...m.idleSessions.slice(0, m.maxVisible),
									...m.idleSessions.filter((s) => s.pinned),
								]);
								const visibleModel = {
									...m,
									orderedBlocks: m.orderedBlocks.filter(
										(block) => block.kind === "conversation" || visibleIdle.has(block.target),
									),
								};
								if (!q) return visibleModel;
								const name = rawName.toLowerCase();
								if (name.includes(q) || envInfo.label.toLowerCase().includes(q) || m.p.path.toLowerCase().includes(q))
									return visibleModel;
								const runRows = m.pRunningRows.filter((r) => (r.c.title ?? "").toLowerCase().includes(q));
								const idle = m.idleSessions.filter((s) =>
									(renameOverrides[s.path] ?? displayName(s)).toLowerCase().includes(q),
								);
								if (runRows.length === 0 && idle.length === 0) return null;
								const matchingIds = new Set(runRows.map((row) => row.c.id));
								const matchingIdle = new Set(idle.slice(0, 50));
								const orderedBlocks = m.orderedBlocks
									.map((block) => {
										if (block.kind === "session") return matchingIdle.has(block.target) ? block : null;
										const rows = block.rows.filter((row) => matchingIds.has(row.c.id));
										return rows.length > 0 ? { ...block, rows } : null;
									})
									.filter((block) => block !== null);
								return {
									...m,
									isCollapsed: false,
									pRunningRows: runRows,
									idleSessions: idle,
									orderedBlocks,
									maxVisible: 50,
									hasMore: false,
								};
							});
							if (q && views.every((v) => v === null)) {
								return <div className="lp-filter-empty">{t("lpFilterNoMatch")}</div>;
							}
							return views.map((m) => {
								if (!m) return null;
								const {
									p,
									pNorm,
									active: projectActive,
									isCollapsed,
									isLoadingSessions,
									pRunningRows,
									idleSessions,
									orderedBlocks,
									maxVisible,
									hasMore,
									actuallyRunningCount,
									unreadCount,
									serverHasMore,
								} = m;
								const switching = transitionCwdNorm !== null && transitionCwdNorm === pNorm;
								const sbx = p.sandbox;
								const dispName = projectDisplayName(p);
								const projectEnv = sbx
									? { label: dispName, isRemote: false, envTag: undefined }
									: parseProjectEnv(p.path, dispName);
								const hasRunning = actuallyRunningCount > 0;
								const hasHistory = idleSessions.length > 0;
								const hasUnread = unreadCount > 0;

								if (!isCollapsed && !q) {
									everExpandedRef.current.add(pNorm);
									// 「曾经展开」只服务收起动画，不能无限累积（每个项目会永久挂一整套子行）。
									// 超过上限就淘汰最老的、当前确实收起的那些。
									if (everExpandedRef.current.size > LP_KEEP_MOUNTED_PROJECTS) {
										for (const key of [...everExpandedRef.current]) {
											if (everExpandedRef.current.size <= LP_KEEP_MOUNTED_PROJECTS) break;
											const owner = views.find((view) => view?.pNorm === key);
											if (owner && !owner.isCollapsed) continue;
											everExpandedRef.current.delete(key);
										}
									}
								}
								const hasPinnedHistory = idleSessions.some((s) => s.pinned);
								const shouldMountChildren =
									!isCollapsed ||
									pRunningRows.length > 0 ||
									hasUnread ||
									projectActive ||
									hasPinnedHistory ||
									everExpandedRef.current.has(pNorm);

								const dropClass =
									dropHint?.path === p.path && dragProject && dragProject !== p.path
										? dropHint.after
											? " drop-after"
											: " drop-before"
										: "";
								return (
									<div
										className={`lp-project-node${dragProject === p.path ? " dragging" : ""}${dropClass}`}
										key={p.path}
										role="treeitem"
										aria-expanded={!isCollapsed}
										aria-selected={projectActive}
										onDragOver={(e) => {
											if (!dragProject || dragProject === p.path) return;
											e.preventDefault();
											e.dataTransfer.dropEffect = "move";
											const r = e.currentTarget.getBoundingClientRect();
											const after = e.clientY > r.top + Math.min(r.height, 32) / 2;
											if (dropHint?.path !== p.path || dropHint.after !== after) setDropHint({ path: p.path, after });
										}}
										onDrop={(e) => {
											if (!dragProject) return;
											e.preventDefault();
											const r = e.currentTarget.getBoundingClientRect();
											moveProject(dragProject, p.path, e.clientY > r.top + Math.min(r.height, 32) / 2);
											setDragProject(null);
											setDropHint(null);
										}}
									>
										<div
											className={`lp-row lp-project-head-row${projectActive ? " active" : ""}${switching ? " switching" : ""}${isCollapsed ? " is-collapsed" : " is-expanded"}${hasRunning ? " has-running" : ""}${hasUnread ? " has-unread" : ""}`}
											draggable={!switching}
											onDragStart={(e) => {
												e.dataTransfer.effectAllowed = "move";
												e.dataTransfer.setData("text/plain", p.path);
												setDragProject(p.path);
											}}
											onDragEnd={() => {
												setDragProject(null);
												setDropHint(null);
											}}
											onMouseLeave={() => setConfirmDel((k) => (k === `proj:${p.path}` ? null : k))}
											onContextMenu={(e) => openProjectMenu(e, p)}
										>
											<button
												type="button"
												className={`lp-project-header-item project-item ${projectActive ? "active" : ""} ${switching ? "switching" : ""}${hasRunning ? " has-running" : ""}${hasUnread ? " has-unread" : ""}`}
												title={`${
													sbx?.sourcePath
														? `${dispName}\n${t("sandboxSourceLabel")}: ${sbx.sourcePath}\n${p.path}`
														: p.path
												}\n${t("lpDragToReorder")}`}
												disabled={switching}
												data-lp-nav=""
												data-project-path={p.path}
												aria-current={projectActive ? "true" : undefined}
												aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
												onClick={() => {
													if (!switching) {
														if (!projectActive && loadProjectClickSwitch()) {
															panelSend({ type: "set_cwd", path: p.path });
															setExpandedProjects((prev) => {
																const norm = normalizeSessionPathKey(p.path);
																if (prev.has(norm)) return prev;
																const next = new Set(prev);
																next.add(norm);
																return next;
															});
														} else {
															toggleProjectExpand(p.path);
														}
													}
												}}
												onDoubleClick={(e) => {
													e.stopPropagation();
													if (switching) return;
													panelSend({ type: "new_chat", cwd: p.path });
													focusComposer();
												}}
											>
												<span
													className="lp-project-chevron"
													aria-hidden="true"
													onClick={(e) => {
														e.stopPropagation();
														toggleProjectExpand(p.path);
													}}
													title={isCollapsed ? t("expandSection") : t("collapseSection")}
												>
													{isCollapsed ? <LuFolder size={14} /> : <LuFolderOpen size={14} />}
												</span>
												{sbx && <LuFlaskConical className="project-icon sandbox-icon" />}
												{renaming === `proj:${p.path}` ? (
													<input
														autoFocus
														className="session-rename-input"
														value={renameDraft}
														placeholder={t("renameProjectPlaceholder")}
														onClick={(e) => e.stopPropagation()}
														onChange={(e) => setRenameDraft(e.target.value)}
														onKeyDown={(e) => {
															e.stopPropagation();
															if (e.key === "Enter" && !e.nativeEvent.isComposing) {
																commitRename(
																	`proj:${p.path}`,
																	{ type: "rename_project", path: p.path },
																	`proj:${p.path}`,
																	p.name ?? "",
																);
															} else if (e.key === "Escape") {
																cancelRename();
															}
														}}
														onBlur={() =>
															commitRename(
																`proj:${p.path}`,
																{ type: "rename_project", path: p.path },
																`proj:${p.path}`,
																p.name ?? "",
															)
														}
													/>
												) : (
													<span className="lp-project-name" title={p.path}>
														{projectEnv.label}
													</span>
												)}
												<span className="lp-env-tag">{projectEnv.envTag ?? "LOCAL"}</span>
												{sbx && (
													<span className={`lp-sandbox-badge ${sbx.ephemeral ? "ephemeral" : "permanent"}`}>
														{sbx.ephemeral ? t("sandboxBadgeEphemeral") : t("sandboxBadgePermanent")}
													</span>
												)}
												<span className="conv-meta-zone">
													{switching && <HalfRingSpinner className="status-spinner-right" />}
													{hasRunning && (
														<span className="lp-project-running-badge" title={t("tabRunning")}>
															<span className="lp-project-running-dot" />
															<span>{actuallyRunningCount}</span>
														</span>
													)}
													{hasUnread && (
														<span className="lp-project-unread-badge" title={t("completedUnreadBadge")}>
															<span className="lp-project-unread-dot" />
															<span>{unreadCount}</span>
														</span>
													)}
													<span className={`project-time ${switching ? "switching-pct" : ""}`}>
														{switching
															? `${transition?.progress ?? 0}%`
															: p.lastUsed > 0
																? formatModified(p.lastUsed)
																: ""}
													</span>
												</span>
											</button>

											<div className="lp-project-actions">
												{!sbx && confirmDel !== `proj:${p.path}` && (
													<button
														type="button"
														className="lp-project-btn lp-project-rename-btn"
														title={t("renameProject")}
														onClick={(e) => {
															e.stopPropagation();
															setConfirmDel(null);
															setRenameDraft(p.name ?? "");
															setRenaming(`proj:${p.path}`);
														}}
													>
														<FiEdit2 />
													</button>
												)}
												<button
													type="button"
													className="lp-project-btn lp-project-new-chat-btn"
													title={t("newChat")}
													onClick={(e) => {
														e.stopPropagation();
														panelSend({ type: "new_chat", cwd: p.path });
														focusComposer();
													}}
												>
													<FiPlus />
												</button>
												<button
													type="button"
													className={`lp-project-btn lp-project-del-btn ${confirmDel === `proj:${p.path}` ? "confirm danger" : ""}`}
													title={
														confirmDel === `proj:${p.path}`
															? sbx
																? t("sandboxActionDestroy")
																: t("deleteProjectConfirm")
															: sbx
																? t("sandboxActionDestroyTip")
																: t("deleteProject")
													}
													onClick={(e) => {
														e.stopPropagation();
														if (confirmDel === `proj:${p.path}`) {
															setConfirmDel(null);
															clearLastCwdIfMatches(p.path);
															clearCachedProject(p.path);
															markProjectRemoved(p.path);
															setRemovedProjectsVersion((v) => v + 1);
															panelSend(
																sbx
																	? { type: "destroy_sandbox", path: p.path }
																	: { type: "remove_project", path: p.path },
															);
														} else {
															setConfirmDel(`proj:${p.path}`);
														}
													}}
												>
													{confirmDel === `proj:${p.path}` ? <FiCheck /> : <FiTrash2 />}
												</button>
												{renderInlineEntries(uiLeftProject, "lp-slot-project", {
													id: p.path,
													kind: "project",
													label: dispName,
												})}
											</div>
										</div>

										{shouldMountChildren && (
											<div
												className={`lp-project-tree-children${isCollapsed ? " is-collapsed" : " is-expanded"}${pRunningRows.length > 0 ? " has-running-rows" : ""}`}
											>
												{orderedBlocks.map((block) => {
													const pinnedVisible = isPinnedRowVisible(isCollapsed, block);
													return (
														<Fragment key={block.key}>
															{block.kind === "conversation" ? (
																block.rows.map((row) => renderSingleConvRow(row, p.path))
															) : (
																<div
																	className={`lp-history-collapsible${isCollapsed && !pinnedVisible ? " collapsed" : " expanded"}${pinnedVisible ? " is-pinned-visible" : ""}`}
																>
																	<div className="lp-history-collapsible-inner">
																		{renderHistorySessionRow(block.target, p.path)}
																	</div>
																</div>
															)}
														</Fragment>
													);
												})}

												<div className={`lp-history-collapsible${isCollapsed ? " collapsed" : " expanded"}`}>
													<div className="lp-history-collapsible-inner">
														{pRunningRows.length === 0 && idleSessions.length === 0 && !failedProjects.has(pNorm) && (
															<div className="lp-project-empty-tip">
																{isLoadingSessions ? (
																	<span>{t("loadingSessions")}</span>
																) : (
																	<span>{t("noSessionsYet")}</span>
																)}
															</div>
														)}

														{failedProjects.has(pNorm) && (
															<button
																type="button"
																className="lp-show-more-row lp-retry-chip"
																disabled={!ready || status !== "open"}
																onClick={() =>
																	requestSessions({
																		type: "list_sessions",
																		path: p.path,
																		limit: serverListLimit(p.path),
																	})
																}
															>
																{t("sessionsLoadFailed")}
															</button>
														)}
														{hasMore && (
															<button
																type="button"
																className="lp-show-more-row"
																data-lp-nav=""
																disabled={loadingMore.has(pNorm)}
																onClick={(e) => {
																	e.stopPropagation();
																	const nextVisible = maxVisible + SESSION_ROWS_STEP;
																	setProjectVisibleCounts((prev) => ({
																		...prev,
																		[pNorm]: nextVisible,
																	}));
																	if (serverHasMore && nextVisible >= idleSessions.length) {
																		const limit = Math.max(SESSION_LIST_FIRST_PAGE, nextVisible + SESSION_ROWS_STEP);
																		requestSessions({ type: "list_sessions", path: p.path, limit });
																	}
																}}
															>
																<span>
																	{loadingMore.has(pNorm)
																		? t("loadingSessions")
																		: t("lpShowMore", {
																				n:
																					idleSessions.length > maxVisible
																						? `${idleSessions.length - maxVisible}${serverHasMore ? "+" : ""}`
																						: "…",
																			})}
																</span>
															</button>
														)}
													</div>
												</div>

												{isCollapsed && hasHistory && (pRunningRows.length > 0 || hasUnread) && (
													<button
														type="button"
														className="lp-collapsed-history-tip"
														data-lp-nav=""
														onClick={(e) => {
															e.stopPropagation();
															toggleProjectExpand(p.path);
														}}
														title={t("expandSection")}
													>
														<span>{t("lpCollapsedHistory", { n: idleSessions.length })}</span>
														<span aria-hidden="true">›</span>
													</button>
												)}
											</div>
										)}
									</div>
								);
							});
						})()}
						{renderPluginRunning()}
					</div>
				)}
			</div>
			{isAgentsSectionShown(uiSections) && (
				<AgentBotsSection
					entry={uiSections?.find((entry) => entry.id === AGENTS_SECTION_ENTRY_ID)}
					active={active}
					activeBotId={activeBotId}
					cwd={cwd}
					botDraftPrompt={botDraftPrompt}
					botDraftDefaultPrompt={botDraftDefaultPrompt}
				/>
			)}
			{hasGroupsSection && (
				<DeviceGroupSection
					entry={uiSections?.find((entry) => entry.id === "host:lp-groups")}
					active={active}
					selectedRoomId={activeGroupId}
					hideWhenEmpty
					autoHeight
				/>
			)}
			{importOpen && (
				<ImportConversationsModal
					cwd={currentCwd || cwd}
					preferredEngine={engine}
					onClose={() => setImportOpen(false)}
					onImported={(target) => {
						// 导入是「服务端写盘」：列表刷新仍走既有的 list_sessions 单一路径（各引擎自己重读历史）。
						requestSessions({ type: "list_sessions", path: target });
					}}
				/>
			)}
		</>
	);
}
