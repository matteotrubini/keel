import { createSessionEditor, type EditSessionHost } from "../adapters/sdk/session-edits.js";
import { isPersistedSession, persistSessionFile } from "../adapters/sdk/session-persist.js";
import { sessionMessageSeqOf } from "../adapters/sdk/view.js";
import { resolveWorkspaceSessionDir } from "../remote-workspace.js";
import { applyConversationApprovalPolicy, createBlankChatOp, isConvBackgroundActive } from "./dispatch-blank-chat.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { PromptAttachment } from "../protocol.js";
import { createProviderHandlers } from "../domains/providers/index.js";
import { createSettingsHandlers } from "../domains/settings/index.js";
import { createCommandHandlers } from "../domains/commands/index.js";
import { createFilesHandlers } from "../domains/files/index.js";
import { createWorktreeHandlers } from "../domains/worktree/index.js";
import {
	createCompactedMessagesHandlers,
	createConversationStateHandlers,
	createPersistConversationHandlers,
	maxOpenConversationsNotice,
	type SessionManagerLike,
} from "../domains/sessions/index.js";
import { createBackgroundHandlers } from "../domains/background/index.js";
import { createScmHandlers } from "../domains/scm/index.js";
import { createPluginsHandlers } from "../domains/plugins/index.js";
import { bindProjectKeyPins, createModelSwitchers } from "../domains/models/index.js";
import { createTurnsEditHandlers, TurnRejectedError, type CancelDiscardedInput } from "../domains/turns/index.js";
import { createTerminalHandlers } from "../domains/terminals/index.js";
import { createGoalHandlersFor } from "./goal-handlers.js";
import { createNativeCliHandlersFor } from "./native-cli-handlers.js";
import { createBotChatHandlersFor } from "./bot-chat-handlers.js";
import { createConversationDispatchHandlers } from "./conversation-handlers.js";
import { deleteProjectSessions, deleteSession } from "./session-delete.js";
import { createExtraHandlers } from "./extra-handlers.js";
import { createToolInfoHandlersFor } from "./tool-info-handlers.js";
import { createPresetHandlers } from "./preset-handlers.js";
import { createQuickAskHandlersFor } from "./quick-ask-handlers.js";
import { createEngineExtrasHandlersFor } from "./engine-extras-handlers.js";
import { createUiBridgeHandlersFor } from "./ui-bridge-handlers.js";
import type { ClientFrames, DispatchAssembly, DispatchRuntime } from "./client-runtime-types.js";
export type { DispatchAssembly, DispatchRuntime } from "./client-runtime-types.js";
import type { DispatchHandlers } from "../adapters/wire/index.js";
import type { DispatchSession } from "../engine-service.js";
import { queueSessionOf } from "../adapters/sdk/queue-requeue.js";
import { createPromptEntry } from "./prompt-entry.js";
import { dispatchToDelegate } from "./delegate-dispatch.js";

/**
 * 一个客户端连接的分发表装配：`handlers()` 里那一大坨对象字面量与各域 handler 组的装配参数都在这里。
 * 搬出 `client-runtime.ts` 只为守住「运行时 = 状态 + 出帧 + 生命周期」：各组 handler 的端口拼装是另一件事
 * （每加一组就长十行）。**谁都没变**：域名、参数、顺序逐字保留。
 * 顺序即覆盖顺序（后 spread 的赢）：额外成员（`forkSession` / `setModel` / …）与对话级派发在最后。
 */
export function createDispatchHandlers(runtime: DispatchRuntime): DispatchAssembly {
	const frames = (): ClientFrames => runtime.requireFrames();
	const surface = runtime.surface();
	/** 腾位口晚绑定：`promptEntry` / 对话级派发在本函数后半段才成型，构造期不能自引（见 `vacateActive`）。 */
	let switchTo: ((id: string) => Promise<void>) | undefined;
	let newBlankChat: (() => Promise<unknown>) | undefined;

	/** 供应商/模型管理面的 24 个 handler：全部转发给宿主端口，未注入即逐个同步抛 `CoreEngineNotReadyError`。 */
	const providerHandlers = createProviderHandlers({
		modelAdmin: runtime.options.modelAdmin,
		// 项目级 key 记忆的写入口（客户端 id 会被孤儿收养改写、工作区每次换目录都变，所以全走活取值）。
		projectKeys: bindProjectKeyPins({
			clientId: () => runtime.options.clientId,
			cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
			memory: () => runtime.options.modelMemory,
			admin: () => runtime.options.modelAdmin,
		}),
		getLang: () => runtime.options.getLang?.() ?? "zh",
	});

	/** 设置/预设/审批规则：端口是 thunk（`SettingsService` 反过来要拿本运行时）。 */
	const settings = createSettingsHandlers({
		settings: () => runtime.options.settingsFrame?.(),
		transport: runtime.options.transport,
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.flush({ forceFull: false });
		},
		releasePendingApprovals: (reason) => runtime.options.releasePendingApprovals?.(reason) ?? 0,
	});

	/** 斜杠命令：`pushSlashCommands` 走宿主端口；读写自定义命令走工作区的文件叶子。 */
	const commands = createCommandHandlers({
		slash: () => runtime.options.slashCommands?.(),
		cwd: () => runtime.options.commandCwd?.() ?? runtime.options.cwd,
		transport: runtime.options.transport,
		commandsPathOf: (root) => runtime.options.commandsPathOf?.(root) ?? `${root}/.pi/commands.json`,
	});

	/** 后台任务：进程树 kill / 端口 diff / job 登记 / 每条 notice 全在宿主，内核只按位转交。
	 * 唯一例外是 `abortBash`：句柄表（`BashKills`）与两条回执都在内核，宿主端口不参与。
	 */
	const background = createBackgroundHandlers({
		background: () => runtime.options.background?.(),
		...(runtime.options.bashKills ? { bashKills: runtime.options.bashKills } : {}),
		emit: (msg) => {
			if (!runtime.options.transport.isClosed()) runtime.options.transport.send(msg);
		},
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		deliverNote: (conversationId, text, structured) => runtime.noteConversation(conversationId, text, structured),
		activeConversationId: () => runtime.activeConversationId(),
	});

	/** SCM 提交信息：git 采集 + 一次独立于对话的模型推断都在宿主端口，内核只转发并回一帧 `scm_data`。 */
	const scm = createScmHandlers({
		scm: () => runtime.options.scmCommitMessage?.(),
		transport: runtime.options.transport,
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
	});

	/** 会话状态：队列摘除 / 草稿 / 子代理收口——全是聚合根 + 草稿叶子的内存操作。 */
	const conversations = createConversationStateHandlers({
		clientId: runtime.options.clientId,
		registry: runtime.registry,
		transport: runtime.options.transport,
		drafts: runtime.drafts,
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		pushSessions: () => {
			if (!runtime.isDisposed()) void runtime.optionalFrames()?.refreshSessions();
		},
		closeSession: (convId) => runtime.options.sessions?.close(convId),
		removeQueued: (kind, text, index, id) => runtime.removeQueued(kind, text, index, id),
		sessionOf: (convId) => queueSessionOf(runtime.options.sessions?.get(convId)?.session),
	});

	/** 工作树：`git worktree` 的细节全在宿主，内核只编排「删当前树先回退 cwd → 刷帧」。 */
	const worktrees = createWorktreeHandlers({
		worktree: () => runtime.options.worktree?.(),
		// 换工作树 = 换工作区（老实现 `switchWorktree` 逐字就是 `setCwd`）。
		workspace: () => surface.workspace(),
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
		currentInfo: () => runtime.currentWorktreeInfo(),
		publish: (info) => {
			runtime.setWorktreeInfo(info);
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		transport: runtime.options.transport,
		getLang: () => runtime.options.getLang?.() ?? "zh",
	});

	/** MCP / 技能 / 市场 / 更新：宿主认得 mcp.json、GitHub、npm registry，内核只按位转发；变更后要重发设置帧。 */
	const pluginHandlers = createPluginsHandlers({
		plugins: () => runtime.options.plugins?.(),
		pushSettings: () => {
			if (!runtime.isDisposed()) runtime.optionalFrames()?.pushSettings();
		},
	});

	/** 文件 / 目录 / 工作区绑定：13 个走 `FilesService`，2 个工作区绑定走内核的重绑链。 */
	const filesHandlers = createFilesHandlers({
		files: () => runtime.options.files?.(),
		workspace: () => surface.workspace(),
	});

	/** 换活动对话前的腾位（老 `displaceActive`）：判据与吸收在 `domains/sessions`；没接会话注册表就无可释放。 */
	const displacePrevious = (conversation: Conversation): void => {
		if (runtime.options.sessions) surface.entity().displace(conversation);
	};

	/**
	 * 移出当前对话前的腾位（老 `vacateActive`）：活动指针必须先离开要移出的那条，否则快照与运行列表的
	 * `conversationId` 还指着一条已摘出注册表的对话。继任者先认老口径「已经列入运行列表」（`conv.listed`），
	 * 再拓到「还在跑 / 已有内容」；都没有才开一条空白对话。**先切后拆**——建不出接替者就不移出。
	 */
	async function vacateActive(id: string): Promise<boolean> {
		if (runtime.registry.activeId() !== id) return true;
		const sessions = runtime.options.sessions;
		const isListed = (convId: string): boolean => surface.conversations().isListed(convId);
		const other = runtime.registry.list().find((conv) => {
			if (conv.id === id) return false;
			if (isListed(conv.id)) return true;
			if (conv.phase === "running") return true;
			const messages = sessions?.get(conv.id)?.session.messages;
			return Array.isArray(messages) && messages.length > 0;
		});
		if (other) await switchTo?.(other.id);
		else await newBlankChat?.();
		return runtime.registry.activeId() !== id;
	}

	/** 对话级派发：只依赖注册表 + 帧出口 + 叶子（不碰会话实体）。 */
	const conversationDispatch = createConversationDispatchHandlers({
		registry: runtime.registry,
		transport: runtime.options.transport,
		persistSessionTitle: runtime.options.persistSessionTitle,
		refreshSessionsFor: (cwd) => runtime.optionalFrames()?.refreshSessionsFor?.(cwd),
		patchSession: (patch) => runtime.optionalFrames()?.patchSession?.(patch),
		cwd: () => runtime.cwd,
		...(runtime.options.viewOf ? { viewOf: runtime.options.viewOf } : {}),
		onActivated: (id) => runtime.publisher.switchConversation(id),
		// 跨项目切对话（老 `applyCwdSideEffects`）：只跟工作区，不重绑会话。
		followActiveProject: () => surface.followActiveProject(),
		requestSnapshot: () => runtime.publisher.request(),
		pushConversations: () => runtime.pushConversations(),
		vacateActive,
		// 老 `switchConversation` 开头的 `displaceActive()`。
		displacePrevious,
		now: () => runtime.options.clock.now(),
		...(runtime.options.isAllowedPath ? { isAllowedPath: runtime.options.isAllowedPath } : {}),
		closeSession: (id) => runtime.options.sessions?.close(id),
		terminalManagerFor: (id) => runtime.options.terminalManagerFor?.(id ?? runtime.registry.activeId()),
		abortActive: async () => {
			const conv = runtime.registry.activeConv();
			const opened = conv ? runtime.options.sessions?.get(conv.id) : undefined;
			await opened?.session.abort?.();
		},
	});
	// 腾位要切的对话与要开的空白对话，都在这份装配里（构造期不能自引，只在实际移出时取值）。
	switchTo = (id) => conversationDispatch.switchConversation(id);

	/** 选模型 / 思考档 / 全局默认模型：会话取「当前对话」；默认模型帧由组合根提供，没装配就不发。 */
	const models = createModelSwitchers({
		clientId: runtime.options.clientId,
		// 活取值：换目录之后项目记忆要落到新目录（与上面的 provider pin 同一口径）。
		cwd: () => runtime.registry.activeConv()?.meta.cwd ?? runtime.cwd,
		transport: runtime.options.transport,
		modelAdmin: runtime.options.modelAdmin,
		modelMemory: runtime.options.modelMemory,
		resolveModel: runtime.options.resolveModel,
		sessionOf: () => {
			const conv = runtime.registry.activeConv();
			return conv ? runtime.options.sessions?.get(conv.id)?.session : undefined;
		},
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.flush({ forceFull: false });
		},
		pushDefaultModel: () => {
			if (!runtime.isDisposed()) runtime.optionalFrames()?.pushDefaultModel();
		},
		onSessionModelChanged: () => {
			const conv = runtime.registry.activeConv();
			if (conv) runtime.options.onSessionModelChanged?.(conv.id);
		},
	});

	/** 消息编辑面（`editMessage` / `deleteMessage` / `retryLast`）：编排在 `domains/turns/edits`，这里只交宿主口。 */
	const turnEdits = createTurnsEditHandlers({
		registry: runtime.registry,
		transport: runtime.options.transport,
		clock: runtime.options.clock,
		// 会话没开会 / 已关 = 没有条目树：`undefined` 让 handler 走「找不到」，不拿半死句柄。
		editorOf: (id) => {
			const sessions = runtime.options.sessions;
			if (!sessions) throw new CoreEngineNotReadyError("turnEdits.editorOf");
			const opened = sessions.get(id);
			return opened ? createSessionEditor(opened.session as unknown as EditSessionHost) : undefined;
		},
		// 重问只能走唯一喂轮出口（`TurnRunner.start` → `feed.ts` → `session-turns.ts`）；附件与 `prompt` 同一条链。
		reask: async (conv, text, attachments) => {
			const opened = runtime.options.sessions?.get(conv.id);
			if (!opened) throw new CoreEngineNotReadyError("turnEdits.reask");
			const prepared = await promptEntry.prepareUserTurn(text, attachments, conv);
			// 重问同样只走投递口：压缩期先留队（排空点重投），而不是把编辑后的重发直接丢掉。
			const receipt = await runtime.turns.deliver(conv, opened.session, prepared, { park: runtime.parkTurn });
			if (receipt.state === "missed") throw new TurnRejectedError(conv.id, receipt.error ?? "resend rejected");
		},
		whenIdle: (id) => runtime.turns.whenIdle(id),
		flushSnapshot: () => void runtime.publisher.flush({ forceFull: false }),
		afterReload: () => runtime.rebindFrames().pushSessions(),
		sessionsChanged: () => runtime.rebindFrames().pushSessions(),
		restoreModel: async (id, model) => {
			const opened = runtime.options.sessions?.get(id);
			if (opened) await opened.session.setModel?.(model);
			runtime.options.onSessionModelChanged?.(id);
		},
		// 截断历史（编辑重问 / 重新生成）前取消被丢弃分支里建好的定时任务（#966）：
		// 实现单源是宿主 `SchedulerStore.cancelUnstartedFromCalls`（它负责「先落盘、后 commit」的顺序）。
		// 没接端口就**不能**给一个空实现：域的判据是「有这个口没」，空实现会让 commit 永不执行（截断丢失）。
		...(runtime.options.cancelDiscardedSchedules
			? {
					cancelDiscarded: (input: CancelDiscardedInput) => runtime.options.cancelDiscardedSchedules!(input),
				}
			: {}),
	});

	/** 目标 / 计划 / 委派：计划落 `plans.json`、偏好落 `client-state.json`，运行面归宿主端口（未注入即抛）。 */
	const goals = createGoalHandlersFor({
		options: runtime.options,
		registry: runtime.registry,
		openConversation: () => runtime.createConversation().id,
		feed: (promptText) => runtime.feedTurn(promptText),
		flushSnapshot: () => runtime.publisher.request(),
	});

	/**
	 * 提示词入口（`prompt` / `new_chat` / 编辑重问共用）：斜杠命令、附件 asides、空白对话复用、出帧
	 * 四条语义都在 `app/prompt-entry.ts` 一处；这里只把本运行时的现成东西递进去。
	 */
	const promptEntry = createPromptEntry({
		clientId: runtime.options.clientId,
		currentCwd: () => runtime.cwd,
		registry: runtime.registry,
		isDisposed: () => runtime.isDisposed(),
		...(runtime.options.sessions ? { sessions: runtime.options.sessions } : {}),
		transport: runtime.options.transport,
		publisher: runtime.publisher,
		pushConversations: () => runtime.pushConversations(),
		markPrompted: (conversationId) => surface.conversations().markPrompted(conversationId),
		feedTurn: (text, queue) => runtime.feedTurn(text, queue),
		drainParked: (conversationId) => runtime.drainParkedPrompts(conversationId),
		createConversation: (init) => runtime.createConversation(init),
		canCreateConversation: (ephemeral, previous) => {
			if (ephemeral) return true;
			if (!surface.makeRoom(runtime.cwd, previous)) {
				const { text, textEn } = maxOpenConversationsNotice();
				if (!runtime.options.transport.isClosed()) {
					runtime.options.transport.send({ type: "notice", level: "error", text, textEn });
				}
				return false;
			}
			return true;
		},
		workspace: () => surface.workspace(),
		setModel: (modelId) => models.setModel(modelId),
		setThinking: (level) => models.setThinking(level),
		setPlanMode: (enabled) => goals.setPlanMode(enabled),
		// 计划模式的权威投影就在本运行时的视图里（与快照同一个源），不另读一份状态。
		planModeOf: () => {
			const conv = runtime.registry.activeConv();
			return conv ? runtime.options.viewOf?.(conv)?.planMode === true : false;
		},
		refreshSessions: async () => {
			if (!runtime.isDisposed()) await runtime.optionalFrames()?.refreshSessions();
		},
		...(runtime.options.slashCommands ? { slash: () => runtime.options.slashCommands?.() } : {}),
		...(runtime.options.attachments ? { attachments: () => runtime.options.attachments?.() } : {}),
		// 设置存储的唯一写者是宿主：内核只按 clientId 读快照（没有设置存储就是空设置）。
		clientSettings: () =>
			runtime.options.stateStore?.()?.getSettingsSnapshot(runtime.options.clientId) ?? ({} as never),
		getLang: () => runtime.options.getLang?.() ?? "zh",
		checkParallelWork: (conv) => runtime.options.checkParallelWork?.(conv),
		dispatchDelegate: (text) =>
			dispatchToDelegate(
				{
					registry: runtime.registry,
					sessions: runtime.options.sessions,
					turns: runtime.turns,
					chatModes: runtime.options.chatModes,
					publisher: runtime.publisher,
					transport: runtime.options.transport,
					getLang: () => runtime.options.getLang?.() ?? "zh",
					openChildConversation: (init) => runtime.openChildConversation(init),
				},
				text,
			),
	});

	/** 原生 CLI 面（未注入即抛）。 */
	const nativeCli = createNativeCliHandlersFor(runtime);
	/** Bot 私聊入口（未注入即抛）。 */
	const botChat = createBotChatHandlersFor(runtime);

	/** 工具信息面（`tool_info` / `tool_prompt`）：SDK 读在 `adapters/sdk/tool-inspector`，覆盖与截断在宿主端口。 */
	const toolInfo = createToolInfoHandlersFor(runtime);
	/** agent / 权限预设：工具集重设与提示词重载在 `adapters/sdk/preset-tools`，权限条目归宿主端口。 */
	const presets = createPresetHandlers(runtime);
	/** 随手问上下文读取：内核解析会话，转录摘取 / 磁盘历史在宿主端口。 */
	const quickAsk = createQuickAskHandlersFor(runtime);
	/** 引擎专属面（DSH 补丁 6 + claude 权限模式 1）：只有转发，宿主端口未注入即同步抛。 */
	const engineExtras = createEngineExtrasHandlersFor(runtime);
	/** UI 桥：dialog / overlay 挂起表转给宿主那份，页面 / 手机调用的挂起表归内核。 */
	const bridge = createUiBridgeHandlersFor(runtime);

	/** 折叠历史：条目树只管读（`SessionManager` 的窄面），投影在纯函数里。 */
	const compacted = createCompactedMessagesHandlers({
		registry: runtime.registry,
		managerOf: (id) => {
			// `TurnCapableSession` 上没有 `sessionManager`（SDK 私有字段）：与 `createSessionEditor` 同一处强转口径。
			const session = runtime.options.sessions?.get(id)?.session as { sessionManager?: SessionManagerLike } | undefined;
			return session?.sessionManager;
		},
		// seq 与快照投影同一口径（`projectSessionMessages` 用 `messages` 数组下标）。
		seqOf: (id) => sessionMessageSeqOf(runtime.options.sessions?.get(id)?.session),
		emit: (msg) => runtime.options.transport.send(msg),
	});

	/** 固化对话：判存在 → 判是否已落盘 → 走 SDK 窄口写转录 → 改指向 → 出帧 → 回执。 */
	const persist = createPersistConversationHandlers({
		registry: runtime.registry,
		sessionOf: (id) => runtime.options.sessions?.get(id)?.session,
		// 会话目录基准跟着对话的 cwd 走（远程工作区镜像到本地同一份口径，老实现逐字相同）。
		sessionBaseDirOf: (conv) => resolveWorkspaceSessionDir(runtime.options.stateStore?.()?.dataDir, conv.meta.cwd),
		sessionPersist: { isPersisted: isPersistedSession, persist: persistSessionFile },
		pushConversations: () => runtime.pushConversations(),
		pushProjects: () => runtime.rebindFrames().pushProjects(),
		flushSnapshot: () => {
			if (!runtime.isDisposed()) runtime.publisher.request();
		},
		notice: (level, text, textEn) => {
			if (runtime.options.transport.isClosed()) return;
			runtime.options.transport.send({ type: "notice", level, text, textEn });
		},
	});

	const sessionDeleteBase = {
		registry: runtime.registry,
		transport: () => runtime.options.transport,
		historyState: () => runtime.historyState(),
		// 根与归属过滤同一个出口（扁平根靠 `matchCwd`）：删项目时不会把别的项目的转录删了。
		historyScanFor: (cwd?: string) => runtime.historyScanFor(cwd),
		createBlankConversation: () => {
			runtime.createConversation();
			runtime.pushConversations();
			runtime.publisher.flush({ forceFull: true });
		},
		now: () => runtime.options.clock.now(),
		...(runtime.options.sessions ? { closeSession: (id: string) => runtime.options.sessions?.close(id as never) } : {}),
		...(runtime.options.isAllowedPath ? { isAllowedPath: runtime.options.isAllowedPath } : {}),
		refreshSessions: async (cwd?: string) => {
			const f = runtime.optionalFrames();
			await (cwd && f?.refreshSessionsFor ? f.refreshSessionsFor(cwd) : f?.refreshSessions());
		},
		isBackgroundActive: (conv: Conversation) => isConvBackgroundActive(runtime.options.retainEvidence, conv),
		...(runtime.options.stateStore
			? { clearPinnedSession: (t: string) => runtime.options.stateStore?.()?.clearPinnedSession?.(t) }
			: {}),
	};
	const handlers: DispatchHandlers = {
		cwd: runtime.cwd,
		workspaceRoots: runtime.roots,
		activeConversationId: () => runtime.activeConversationId(),
		flushSnapshot: (forceFull?: boolean) => {
			if (runtime.isDisposed()) return;
			runtime.publisher.flush({ forceFull });
		},
		// 裸 get_state（没报 since）= 客户端手上没有状态 → 必须真发全量；报了 since 走闸门。
		respondWithSnapshot: (send, options?: { since?: number; force?: boolean }) => {
			if (runtime.isDisposed()) return;
			// `sink: send` 是这条连接的帧出口：只有它有「手上是哪份 rev」的基线，别的 tab 不受影响。
			runtime.publisher.flush({
				forceFull: options?.force ?? options?.since === undefined,
				...(options?.since !== undefined ? { since: options.since } : {}),
				sink: send,
			});
		},
		getLang: () => runtime.options.getLang?.() ?? "zh",
		emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => {
			if (runtime.isDisposed()) return;
			runtime.options.transport.send({ type: "notice", level, text, ...(textEn ? { textEn } : {}) });
		},
		newChat: async (...args: Parameters<DispatchSession["newChat"]>) => {
			if (runtime.isDisposed()) return false;
			if (!runtime.cwd) {
				runtime.options.transport.send({
					type: "notice",
					level: "error",
					text: "请先打开一个项目再新建对话。",
					textEn: "Please open a project before starting a new conversation.",
				});
				return false;
			}
			const [, ephemeral, onReady, , botId] = args; // `botId` → `kind: "bot"`：私聊 = 普通对话 + 一个会话级 Bot 身份。
			let botName: string | undefined;
			if (botId) {
				try {
					botName = (await runtime.options.bots?.()?.resolve(botId))?.name;
				} catch {}
			}
			// 临时对话（`ephemeral`）不复用空白对话：老实现同口径，它要的是一条新记录。
			const previous = runtime.registry.activeConv();
			const conv = promptEntry.startNewChat(botId, ephemeral !== true, botName);
			if (!conv) return false;
			if (previous && previous.id !== conv.id) displacePrevious(previous);
			// 老 `newChat` 的 `displaceActive()`：换到新对话后立刻给旧对话腾位——正在跑 / 被保留的记进运行列表，
			// 否则它这一轮跑完就从列表里消失（`inRunningList` 按 `listed` 判）。复用空白对话时 `previous === conv`，不腾。
			// 开会话**不等**、也不占工作区队列：new_chat 的语义是「立刻换到新对话」，而开会话可能被正在跑的
			// 那一轮拖住（SDK 侧一条条来）。等它会把队列后面的 switch_conversation / set_cwd 一起卡死。
			// 会话仍先开（第一轮不必再等），失败只记一笔：真错误在喂轮时会带着回来。
			if (runtime.options.sessions) {
				void runtime.options.sessions.ensure(conv).catch((err) => {
					console.error("[newChat session.ensure error]", err);
				});
			}
			promptEntry.publishNewChat(true);
			onReady?.(conv.id);
			return true;
		},
		prompt: (text: string, attachments?: PromptAttachment[], queue?: boolean) =>
			promptEntry.submit(text, attachments, queue),
		submitPrompt: (req: { text: string; attachments?: PromptAttachment[]; queue?: boolean; clientId?: string }) =>
			promptEntry.submit(req.text, req.attachments, req.queue, req.clientId),
		resolveToolApproval: (id, decision, editedParams, reason, scope) =>
			runtime.options.resolveToolApproval?.(id, decision, editedParams, reason, scope) ?? false,
		resolveQuestion: (id, answers, cancelled, cancelReason) =>
			runtime.options.resolveQuestion?.(id, answers, cancelled, cancelReason) ?? false,
		answerQuestion: async (id, answers, cancelled, cancelReason) => {
			await runtime.options.answerQuestion?.(id, answers, cancelled, cancelReason);
		},
		pushSettings: () => frames().pushSettings(),
		pushDefaultModel: () => frames().pushDefaultModel(),
		refreshSessions: () => frames().refreshSessions(),
		pushProjects: () => frames().pushProjects(),
		listModels: () => frames().listModels(),
		...providerHandlers,
		...settings,
		...commands,
		...filesHandlers,
		...worktrees,
		...surface.sandbox(),
		...conversations,
		...background,
		...scm,
		...pluginHandlers,
		...turnEdits,
		...goals,
		...nativeCli,
		...botChat,
		...toolInfo,
		...presets,
		...quickAsk,
		...engineExtras,
		resolveDialog: (id, value) => bridge.resolveDialog(id, value),
		handleTuiOverlayInput: (id, data) => bridge.handleTuiOverlayInput(id, data),
		handleTuiOverlayResize: (id, cols, rows) => bridge.handleTuiOverlayResize(id, cols, rows),
		handleTuiOverlayCancel: (id) => bridge.handleTuiOverlayCancel(id),
		installPiAgent: () => bridge.installPiAgent(),
		pageCall: (req, signal, conversationId) => bridge.pageCall(req, signal, conversationId),
		resolvePageCall: (id, ok, result, error) => bridge.resolvePageCall(id, ok, result, error),
		resolvePhoneCall: (id, ok, result, error) => bridge.resolvePhoneCall(id, ok, result, error),
		phoneCall: (req, signal, conversationId) => bridge.phoneCall(req, signal, conversationId),
		...compacted,
		...persist,
		...createExtraHandlers(runtime, frames),
		...createTerminalHandlers(),
		// 会话实体：切转录 / 钉子 / 分叉 / 回滚（磁盘钉子归设置存储，帧只刷当前项目）。
		switchSession: (path: string, sessionId?: string, independent?: boolean) =>
			surface.entity().switchSession(path, sessionId, independent),
		pinSession: (path: string, pinned: boolean) => surface.pins().pinSession(path, pinned),
		setConversationPinned: (id: string, pinned: boolean) => surface.pins().setConversationPinned(id, pinned),
		forkSession: (messageId: string, position?: "before" | "at", conversationId?: string) =>
			surface.forks().forkSession(messageId, position, conversationId),
		rollbackSession: (messageId: string, conversationId?: string) =>
			surface.rollbacks().rollbackSession(messageId, conversationId),
		// 跨项目刷列表：钉子落在会话归属项目上，但那个项目目录只有宿主认得，这里只重扫当前项目。
		pushSessionsForCwd: (targetCwd: string) => frames().refreshSessionsFor?.(targetCwd) ?? Promise.resolve(),
		setModel: (modelId: string) => models.setModel(modelId),
		setDefaultModel: (modelId: string) => models.setDefaultModel(modelId),
		clearDefaultModel: () => models.clearDefaultModel(),
		setThinking: (level: string) => models.setThinking(level),
		setApprovalPolicy: (partial: { conversationId?: string; allowAll?: boolean; categories?: string[] }) =>
			applyConversationApprovalPolicy(runtime, partial),
		deleteSession: (path: string) =>
			deleteSession(
				{
					...sessionDeleteBase,
					switchSessionTo: (t) => surface.entity().switchSession(t),
				},
				path,
			),
		deleteProjectSessions: (path: string) => deleteProjectSessions({ ...sessionDeleteBase }, path),
		// 对话级派发（切对话 / 终端归属 / 脚本 / 计数 / 消息 / 历史行与对话改名 / 关闭 / 中止）。
		...conversationDispatch,
	};
	// 分发表晚绑定：腾位（`vacateActive`）需要建一条**不复用当前对话**的新空白对话，否则唯一空白对话无法移出。
	newBlankChat = createBlankChatOp(runtime, promptEntry, displacePrevious);

	return {
		handlers,
		// UI 桥的挂起表：连接断开时把每一条挂起 Promise 都结算成失败（不留空转的定时器与永不 settle 的调用）。
		dispose: () => bridge.dispose(),
	};
}
