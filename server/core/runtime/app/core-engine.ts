import type { DispatchSession, EngineService } from "../engine-service.js";
import {
	SharedViewerRegistry,
	dispatchBackgroundPageCall,
	disposeAllCoreResources,
	findScheduledConversationFile,
	releaseScheduledConversation,
} from "./shared-conversation.js";
import type { ElsewhereRunning, ServerMessage } from "../protocol.js";
import { toServiceInfo, launchOrigin } from "../launch-origin.js";
import type { ModelAdminPort } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import { QuiesceRejectedError } from "../contracts/quiesce.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import { PluginToolsBinder } from "./plugin-tools-binder.js";
import { createProjectSource } from "../adapters/state/index.js";
import {
	chatFromPlugin,
	mcpProjectCwds,
	notifyPluginModelChange,
	pickPluginClient,
	readConversationForPlugins,
	refreshMcpProject,
} from "./plugin-engine-hooks.js";
import type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
	PluginToolEvent,
} from "../contracts/plugin.js";
import type { AskUserWaiter, createApprovalWaiter } from "../domains/interactions/index.js";
type ApprovalWaiter = ReturnType<typeof createApprovalWaiter>;
import { DEFAULT_PI_CAPABILITIES } from "../engine-capabilities.js";
import type { AgentEngineCapabilities } from "../protocol.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import { SubagentRegistry } from "../domains/subagents/registry.js";
import { ClientRuntime } from "./client-runtime.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import { resolvePiEngineAttach } from "./engine-mode.js";
import { executeDismissConversation } from "./engine-dismiss.js";
import { resolveServerLang, type ServerLang } from "../i18n.js";
import { saveInterruptedRuns } from "./interrupted-runs.js";
import { activeConversationsOf, pendingMessagesOf, registeredProviderIdsOf, serviceStatusOf } from "./engine-status.js";
import { initializeConnection } from "./connection-init.js";
import {
	applyPluginAgentTools,
	applyPluginCommandCatalog,
	pluginToolFilter,
	refreshBackgroundServers,
	type PluginRefreshHost,
} from "./plugin-refresh.js";
import {
	buildCoordination,
	findSessionOwnerWithClaims,
	listParallelProjectPeers,
	notifyParallelWork,
	type CoordinationHost,
	type ParallelProjectPeer,
	chatFromScheduler,
	releaseSchedulerClient,
	wakeConversation,
	getConversationInfo,
	getConversationInfoBySessionFile,
} from "./engine-coordination.js";
import {
	armOfflineRowExpiry,
	checkHeldSessionNotice,
	clearOfflineRows,
	listExternalRunning,
	offlineRowsTtlMs,
} from "./engine-elsewhere.js";
import { bindSink, detachSink, type SocketLedger } from "./engine-socket-ledger.js";
import { adoptOrphanRuntime, findAdoptableOrphan } from "./engine-orphans.js";
import { TranscriptClaims } from "./transcript-claims.js";
import {
	executeTakeOverConversation,
	peekElsewhereQuestion,
	navigateQuestion,
	answerElsewhereQuestion,
	resolveGlobalQuestion,
} from "./engine-takeover.js";
import { isOrphanAdoptionExcludedClientId, isUnattendedClientId } from "../client-id-utils.js";
import { isInsideSessionsDir } from "../session-search.js";
import {
	broadcastGlobalInteractions,
	relayUnattendedInteractionFrame,
	resolveGlobalToolApproval,
	sendGlobalInteractionsTo,
	settleClientWaiters,
} from "./global-interactions.js";
import { assembleClient } from "./client-assembly.js";

export { CoreEngineNotReadyError };
import type { CoreEngineOptions } from "./core-engine-options.js";
import type { FrameSender } from "./snapshot-host.js";
export type * from "./core-engine-options.js";

export type { FrameSender } from "./snapshot-host.js";

/**
 * 新树的对外门面：只持有 EngineService 的生命周期与按客户端的运行时。
 * 这里禁止出现业务分支——门面里每多一个 `if`，编排就又回到了上帝对象。
 */
export class CoreEngine implements EngineService {
	onQuit?: () => boolean;
	onToolEvent?: ((ev: PluginToolEvent) => void) | undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	onConversationChanged?: (() => void) | undefined;
	onClientModelChanged?: ((snap: PluginConversationSnapshot) => void) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
	private readonly pluginModelKeys = new Map<string, string>();
	/** 手机通知回调：组合根 `wireEngineHooks` 在引擎建好后装上（内核只转发事件，不自己投递）。 */
	onNotificationEvent?: (event: MobileNotificationEvent) => void | Promise<void>;
	/**
	 * 组合根 `wireEngineHooks` 装上的插件级钩子：装了就调、没装就没有。类型直接引用 `EngineService`
	 * 的声明（重写一遍就会长成第二套契约）；显式声明是因为 `implements` 不会把 interface 的可选成员
	 * 带进类类型，不写这几行 `this.toolGuard` 就编译不过（赋值在构造之后，与 `onQuit` 同手法）。
	 */
	toolGuard?: EngineService["toolGuard"];
	pluginToolsProvider?: EngineService["pluginToolsProvider"];
	pluginCommandsProvider?: EngineService["pluginCommandsProvider"];
	pluginBgTasksProvider?: EngineService["pluginBgTasksProvider"];
	pluginStopBgTask?: EngineService["pluginStopBgTask"];
	private readonly runtimes = new Map<string, ClientRuntime>();
	private readonly claims = new TranscriptClaims();
	private readonly offlineSince = new Map<string, number>();
	private readonly offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly sharedViewers = new SharedViewerRegistry();
	private readonly takeoverFlights = new Map<string, Promise<void>>();
	private readonly askWaiters = new Map<string, AskUserWaiter>();
	private readonly approvalWaiters = new Map<string, ApprovalWaiter>();
	private readonly subagentsRegistry = new SubagentRegistry({ now: () => Date.now() });
	/** 语言是「每客户端」的（`client-state` 里按 clientId 存 locale），不是进程级。 */
	private readonly langs = new Map<string, ServerLang>();
	private socketCount = 0;
	private quiescedSince: number | undefined;

	private readonly stateStore: SettingsStorePort;
	private readonly projectSource: ReturnType<typeof createProjectSource>;
	/** 进程级模型/供应商管理面：一次引擎一份（老实现也是进程级），所有客户端共用。 */
	private modelAdmin: ModelAdminPort | undefined;
	/** 每个客户端的帧出口（进程级广播用，如模型/供应商面）：**只放最新的那一个**，重连就换掉。会话帧不走这里，
	 * 走 `deliverTo()` 扇出到该 clientId 此刻活着的**每个** socket（老 `emit()` 扇出到 `sinks` 的口径）。 */
	private readonly senders = new Map<string, FrameSender>();
	/** 每个客户端此刻还活着的 socket（老实现 `sinks` 账）：最后一个走了才拆运行时。 */
	private readonly sockets = new Map<string, Set<FrameSender>>();
	/** 连接期初始态的重推口（老 `attachSink()` 那一次整包推）：重连时原样再跑一次。 */
	private readonly connectFrames = new Map<string, () => void>();
	/** 插件工具与会话的绑定账（开会话时装什么 / 目录变了怎么跟上）：一份账在本进程内，与 runtime 同寿命。 */
	private readonly pluginTools = new PluginToolsBinder(() => this.options.pluginToolSync?.());

	constructor(
		private readonly cwd: string,
		private readonly options: CoreEngineOptions,
	) {
		this.stateStore = options.stateStore;
		this.projectSource = createProjectSource({
			store: options.stateStore,
			...(options.agentDir ? { agentDir: options.agentDir } : {}),
		});
	}

	/** 模型管理面由宿主建（结构性适配器），内核只按窄面调用；没装配就当能力未接。 */ private modelAdminPort():
		ModelAdminPort | undefined {
		if (!this.options.modelAdmin) return undefined;
		this.modelAdmin ??= this.options.modelAdmin({
			emit: (msg) => {
				for (const send of this.senders.values()) send(msg);
			},
			flushSnapshot: () => {
				for (const runtime of this.runtimes.values()) runtime.handlers().flushSnapshot();
			},
			isDisposed: () => this.runtimes.size === 0,
			pushModels: async () => {
				for (const runtime of this.runtimes.values()) runtime.handlers().listModels();
			},
		});
		return this.modelAdmin;
	}

	async attach(clientId: string, send: FrameSender): Promise<DispatchSession> {
		if (!(this.options.attach ?? resolvePiEngineAttach())) throw new CoreEngineNotReadyError("attach");
		this.clearOffline(clientId);
		const existing = this.runtimes.get(clientId);
		if (existing) {
			// 同 clientId 重连（刷新 / 重开标签页）：把新 socket 记成最新出口，并把连接期初始态重推一遍——
			// 新连接没有任何基线（老 `attachSink()` 也是每挂一个 sink 就整包推）。
			// 同一 clientId 此刻还活着的旧 socket 同样收到这批：那是老 `emit()` 的扇出口径（镜像，不是被换掉的连接）。
			this.bindSender(clientId, send);
			this.connectFrames.get(clientId)?.();
			existing.publisher.flush();
			this.notifyExternalRunning(clientId);
			sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
			return existing.handlers();
		}
		const orphan = isOrphanAdoptionExcludedClientId(clientId)
			? null
			: findAdoptableOrphan(this.runtimes, this.sockets, clientId);
		if (orphan) {
			const onAdopted = this.options.onClientAdopted ? { onClientAdopted: this.options.onClientAdopted } : {};
			const clearOffline = (id: string) => this.clearOffline(id);
			const bindSender = (id: string, s: FrameSender) => this.bindSender(id, s);
			adoptOrphanRuntime({
				orphan,
				clientId,
				send,
				runtimes: this.runtimes,
				askWaiters: this.askWaiters,
				approvalWaiters: this.approvalWaiters,
				connectFrames: this.connectFrames,
				clearOffline,
				bindSender,
				...onAdopted,
			});
			this.notifyExternalRunning();
			sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
			return orphan.runtime.handlers();
		}
		// 排空期只拒**新建**（老实现同一处：`agent-service-daemon.ts` 的 `if (this.quiesced) throw`）；
		// 已持有运行时的客户端照常重连——排空要能观察存量，不该把正在看的页面锁在外面。
		if (this.isQuiesced()) throw new QuiesceRejectedError("新连接被拒绝，请等服务器恢复后重试");
		this.bindSender(clientId, send);
		const heldNotice = this.cwd
			? await checkHeldSessionNotice(this.runtimes, this.sockets, this.options.agentDir ?? this.cwd, this.cwd, clientId)
			: undefined;
		const { runtime, faces, sessions, deliver } = assembleClient({
			clientId,
			cwd: this.cwd,
			options: this.options,
			stateStore: this.stateStore,
			projectSource: this.projectSource,
			pluginTools: this.pluginTools,
			deliverTo: (cid, msg) => this.deliverTo(cid, msg),
			// 共享会话的观众也是 sink：各自一份基线（快照不走 `deliverTo`，它只管「发一帧」）。
			forwardSharedSnapshot: (cid, product, options) => this.sharedViewers.forwardSnapshot(cid, product, options),
			runtimes: this.runtimes,
			sockets: this.sockets,
			claims: this.claims,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			modelAdminPort: () => this.modelAdminPort(),
			langOf: (cid) => this.langOf(cid),
			setLang: (cid, next) => this.langs.set(cid, next),
			listExternalRunning: (cid) => this.listExternalRunning(cid),
			notifyExternalRunning: (cid) => this.notifyExternalRunning(cid),
			toolGuard: this.toolGuard,
			...(this.options.retainEvidence
				? { retainEvidence: (cid, conv) => this.options.retainEvidence!(cid, conv) }
				: {}),
			pluginToolFilter: (cid, conv) => this.pluginToolFilter(cid, conv),
			onToolEvent: this.onToolEvent,
			onRunEvent: this.onRunEvent,
			onClientCwdChanged: this.onClientCwdChanged,
			onTurnSettledOffline: (cid, rt) => {
				armOfflineRowExpiry(cid, rt, this.offlineSince, this.offlineTimers, () => this.notifyExternalRunning());
				this.notifyExternalRunning();
			},
			onConversationChanged: this.onConversationChanged,
			onNotificationEvent: this.onNotificationEvent,
			pluginCommandsProvider: this.pluginCommandsProvider,
			pluginBgTasksProvider: this.pluginBgTasksProvider,
			pluginStopBgTask: this.pluginStopBgTask,
			notifyPluginModelChange: (cid, convId) => this.notifyPluginModelChange(cid, convId),
			subagentsRegistry: this.subagentsRegistry,
			findSessionOwner: (target, excludeClientId) => this.findSessionOwner(target, excludeClientId),
			// 别处开着、没在跑：过户到本客户端再打开；返回值必须透传，false = 没搬成，调用方 fail-closed。
			takeOverElsewhere: (targetClientId, owner) =>
				this.takeOverConversation(targetClientId, owner.clientId, owner.conversationId),
			checkParallelWork: (clientId, conv) => notifyParallelWork(this.coordinationHost, clientId, conv),
			fallbackPageCall: (req, signal) => this.dispatchBackgroundPageCall(req, signal),
		});
		this.runtimes.set(clientId, runtime);
		// A + K + B：连接期建首条空白对话、挂 quiesce 门、推初始态帧（重连时同一份重推）。
		this.connectFrames.set(
			clientId,
			await initializeConnection({
				runtime,
				faces,
				sessions,
				modelAdmin: this.modelAdmin,
				stateStore: this.stateStore,
				clientId,
				emit: deliver,
				isQuiesced: () => this.isQuiesced(),
			}),
		);
		// 收尾这一帧是「新 socket 手上没有基线」的兜底：连接期已经推过（`listProviderKeys()` 这种只读帧
		// 会顺带 flush）就走闸门去重，不再强制全量——否则同一份内容冷开就是两帧（issue #965 的出帧预算）。
		// 重连分支（同一个运行时、新 socket）才需要强制：那份基线属于**上一个** socket。
		runtime.publisher.flush();
		if (heldNotice) deliver(heldNotice);
		this.notifyExternalRunning(clientId);
		sendGlobalInteractionsTo(this.globalInteractionsDeps(), clientId);
		this.onClientCwdChanged?.(runtime.cwd, [...runtime.roots]);
		this.onConversationChanged?.();
		return runtime.handlers();
	}

	deliverTo(clientId: string, msg: ServerMessage): void {
		const sockets = this.sockets.get(clientId);
		if (sockets) {
			for (const send of sockets) send(msg);
		}
		if (isUnattendedClientId(clientId)) {
			relayUnattendedInteractionFrame(this.globalInteractionsDeps(), clientId, msg);
		}
	}

	/** 记一个活着的帧出口：最新的记进 `senders`（进程级广播用），全部留账（拆连接要看还有没有活 socket）。 */
	private bindSender = (clientId: string, send: FrameSender): void => bindSink(this.socketLedger, clientId, send);

	/** 这条连接此刻的账（帧出口 / 活 socket / 离线计时）：`engine-socket-ledger.ts` 只认这几个字段。 */
	private get socketLedger(): SocketLedger {
		return {
			sockets: this.sockets,
			senders: this.senders,
			runtimes: this.runtimes,
			connectFrames: this.connectFrames,
			offlineSince: this.offlineSince,
			offlineTimers: this.offlineTimers,
			cleanupRuntime: (id, runtime) => this.cleanupClientRuntime(id, runtime),
			notifyExternalRunning: (id) => this.notifyExternalRunning(id),
		};
	}

	/** 一条 socket 走了：逻辑全在 `engine-socket-ledger.ts`（最后一条才收运行时）。 */
	detach = (clientId: string, send: FrameSender): void => detachSink(this.socketLedger, clientId, send);

	private cleanupClientRuntime(clientId: string, runtime: ClientRuntime): void {
		this.sharedViewers.cleanupClient(clientId, this.runtimes);
		const askWaiter = this.askWaiters.get(clientId);
		const approvalWaiter = this.approvalWaiters.get(clientId);
		this.runtimes.delete(clientId);
		this.connectFrames.delete(clientId);
		this.askWaiters.delete(clientId);
		this.approvalWaiters.delete(clientId);
		this.clearOffline(clientId);
		runtime.dispose();
		settleClientWaiters(askWaiter, approvalWaiter);
		if (isUnattendedClientId(clientId)) broadcastGlobalInteractions(this.globalInteractionsDeps(), clientId);
	}

	get = (clientId: string): DispatchSession | undefined => this.runtimes.get(clientId)?.handlers();
	holdsConversation = (clientId: string, convId: string): boolean =>
		Boolean(this.runtimes.get(clientId)?.registry.has(convId));

	async disposeAll(): Promise<void> {
		disposeAllCoreResources({
			recordInterruptedRuns: () => this.recordInterruptedRuns(),
			offlineTimers: this.offlineTimers,
			offlineSince: this.offlineSince,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			runtimes: this.runtimes,
			claims: this.claims,
			senders: this.senders,
			sockets: this.sockets,
			connectFrames: this.connectFrames,
			projectSource: this.projectSource,
		});
		this.socketCount = 0;
		this.quiescedSince = undefined;
	}

	recordInterruptedRuns = (): void => saveInterruptedRuns(this.stateStore, this.runtimes);
	noteSocketOpen = (): void => {
		this.socketCount += 1;
	};
	noteSocketClose = (): void => {
		this.socketCount = Math.max(0, this.socketCount - 1);
	};
	isQuiesced = (): boolean => this.quiescedSince !== undefined;
	quiesce = (): void => {
		this.quiescedSince ??= Date.now();
	};
	unquiesce = (): void => {
		this.quiescedSince = undefined;
	};
	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		const at = this.quiescedSince;
		return at === undefined ? { quiesced: false } : { quiesced: true, quiescedSince: at };
	}
	serviceStatus(): ReturnType<EngineService["serviceStatus"]> {
		return serviceStatusOf({
			version: this.options.version,
			cwd: this.cwd,
			quiesce: this.quiesceInfo(),
			connectedClients: this.socketCount,
			runtimes: this.runtimes,
			service: toServiceInfo(launchOrigin()),
		});
	}
	activeConversations(): number {
		return activeConversationsOf(this.runtimes);
	}
	pendingMessages(): number {
		return pendingMessagesOf(this.runtimes);
	}
	/** 插件刷新要的窄面（运行态 / 账 / 钩子）：`plugin-refresh.ts` 只认这几个字段。 */
	private get pluginHost(): PluginRefreshHost {
		return {
			runtimes: this.runtimes,
			pluginTools: this.pluginTools,
			...(this.pluginToolsProvider ? { pluginToolsProvider: this.pluginToolsProvider } : {}),
			stateStore: this.stateStore,
		};
	}

	applyPluginAgentTools = (): void => applyPluginAgentTools(this.pluginHost);
	applyPluginCommandCatalog = (): void => applyPluginCommandCatalog(this.pluginHost);
	refreshBackgroundServers = (): void => refreshBackgroundServers(this.pluginHost);
	private pluginToolFilter = (clientId: string, conv: Conversation): PluginAgentToolFilter =>
		pluginToolFilter(this.pluginHost, clientId, conv);

	/**
	 * 换语言：整件事归这一条连接的设置面（老 `ClientSession.setLocale()`）——落盘 locale，
	 * 同语种只重发一帧 `settings_state`，换语族才重应用。门面只递 code，不另写一份分支。
	 */
	async setLocale(clientId: string, locale: string): Promise<void> {
		const code = locale.trim().slice(0, 16);
		if (!code) return;
		await this.runtimes.get(clientId)?.handlers().setLocale(code);
	}

	/** 当前语言：优先本次会话里刚设的，否则从 `client-state` 的 locale 推导（与老实现同口径）。 */
	private langOf(clientId: string): ServerLang {
		return this.langs.get(clientId) ?? resolveServerLang(this.stateStore.get(clientId).locale);
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		return readConversationForPlugins(this.runtimes, opts);
	}
	pluginClient(): DispatchSession | undefined {
		return pickPluginClient(this.runtimes);
	}
	chatFromPlugin(pluginId: string, req: PluginChatRequest) {
		return chatFromPlugin(
			{ runtimes: this.runtimes, attach: (id, send) => this.attach(id, send), isQuiesced: () => this.isQuiesced() },
			pluginId,
			req,
		);
	}
	private notifyPluginModelChange(clientId: string, conversationId: string): void {
		notifyPluginModelChange(this, this.pluginModelKeys, this.runtimes, clientId, conversationId);
	}
	mcpProjectCwds(): string[] {
		return mcpProjectCwds(this.runtimes);
	}
	refreshMcpProject(cwd: string): void {
		refreshMcpProject(this.runtimes, cwd);
	}
	/** 已开会话里通过扩展注册的供应商 ID（供 ModelAdmin 面板合并，#1030）。 */
	registeredProviderIds(): string[] {
		return registeredProviderIdsOf(this.runtimes);
	}
	private get elsewhereDeps() {
		return {
			runtimes: this.runtimes,
			sockets: this.sockets,
			offlineSince: this.offlineSince,
			hasQuestionOf: (cid: string, convId: string) =>
				Boolean(this.askWaiters.get(cid)?.pendingForSnapshot(convId).length),
		};
	}
	private get takeoverDeps() {
		return {
			runtimes: this.runtimes,
			takeoverFlights: this.takeoverFlights,
			notifyExternalRunning: (changed?: string) => this.notifyExternalRunning(changed),
			sendNotice: (id: string, notice: ServerMessage) => this.runtimes.get(id)?.options.transport.send(notice),
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			subagentsRegistry: this.subagentsRegistry,
		};
	}
	listExternalRunning(excludeClientId: string): ElsewhereRunning[] {
		return listExternalRunning(this.elsewhereDeps, excludeClientId, offlineRowsTtlMs());
	}
	private notifyExternalRunning(excludeClientId?: string): void {
		for (const [id, r] of this.runtimes) {
			if (id !== excludeClientId) {
				try {
					r.pushConversations();
				} catch {}
			}
		}
	}
	private clearOffline(clientId: string): void {
		clearOfflineRows(clientId, this.offlineSince, this.offlineTimers);
	}
	takeOverConversation = (targetId: string, ownerId: string, convId: string): Promise<boolean> =>
		executeTakeOverConversation(this.takeoverDeps, targetId, ownerId, convId);
	async dismissConversation(clientId: string, msg: Parameters<typeof executeDismissConversation>[2]): Promise<boolean> {
		return executeDismissConversation(
			{
				runtimes: this.runtimes,
				sockets: this.sockets,
				deliverTo: (id, p) => this.deliverTo(id, p),
				cleanupOfflineRuntime: (oid, ort) => this.cleanupClientRuntime(oid, ort),
				notifyExternalRunning: (oid) => this.notifyExternalRunning(oid),
			},
			clientId,
			msg,
		);
	}
	async peekElsewhereQuestion(targetId: string, ownerId: string, convId: string): Promise<void> {
		peekElsewhereQuestion(this.takeoverDeps, targetId, ownerId, convId);
	}
	async navigateQuestion(targetId: string, id: string): Promise<void> {
		await navigateQuestion(this.takeoverDeps, targetId, id);
	}
	answerElsewhereQuestion = (
		...args: [string, string, string, Parameters<typeof answerElsewhereQuestion>[4], boolean?, string?]
	) => Promise.resolve(answerElsewhereQuestion(this.takeoverDeps, ...args));
	private globalInteractionsDeps() {
		return {
			runtimes: this.runtimes,
			askWaiters: this.askWaiters,
			approvalWaiters: this.approvalWaiters,
			deliverTo: (cid: string, msg: ServerMessage) => this.deliverTo(cid, msg),
		};
	}
	resolveGlobalQuestion = (
		...args: [string, Parameters<typeof resolveGlobalQuestion>[2], boolean?, string?, string?]
	): boolean => resolveGlobalQuestion(this.askWaiters, ...args);
	resolveGlobalToolApproval = (
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		_scope?: "once" | "category" | "all",
		owner?: string,
	): boolean => resolveGlobalToolApproval(this.approvalWaiters, id, decision, editedParams, reason, owner);
	getCapabilities(): AgentEngineCapabilities {
		return DEFAULT_PI_CAPABILITIES;
	}
	findSessionOwner(sessionFile: string, excludeClientId?: string) {
		return findSessionOwnerWithClaims(this.runtimes, this.sockets, this.claims, sessionFile, excludeClientId);
	}
	listParallelProjectPeers(cwd: string, excludeConvId?: string, excludeClientId?: string): ParallelProjectPeer[] {
		return listParallelProjectPeers(this.runtimes, this.sockets, cwd, excludeConvId, excludeClientId);
	}
	/**
	 * 协调层（定时任务投递 / 唤醒 / 并行提醒）要的那份自理面：`engine-coordination.ts` 只认这一份，
	 * 门面自己的私有账不外泄。取数的分支（开关、另一引擎的并行者）也住在那里。
	 */
	private get coordinationHost(): CoordinationHost {
		return {
			isQuiesced: () => this.isQuiesced(),
			attach: (clientId, send) => this.attach(clientId, send),
			runtimes: this.runtimes,
			sockets: this.sockets,
			deliverTo: (clientId, msg) => this.deliverTo(clientId, msg),
			clearOffline: (clientId) => this.clearOffline(clientId),
			cleanupRuntime: (clientId, runtime) => this.cleanupClientRuntime(clientId, runtime),
			notifyExternalRunning: (clientId) => this.notifyExternalRunning(clientId),
			parallelReminderEnabled: (clientId) => this.stateStore.getSettings(clientId)?.parallelReminderEnabled !== false,
			externalParallelPeers: (cwd, convId, clientId) => this.options.externalParallelPeers?.(cwd, convId, clientId),
			// 会话边界：pi 只认自己 sessions 根下的转录（与 `switch_session` 同一个判据）。
			ownsSessionFile: (file) => isInsideSessionsDir(this.options.agentDir ?? this.cwd, file),
		};
	}
	chatFromScheduler = (task: Parameters<typeof chatFromScheduler>[1], opts?: Parameters<typeof chatFromScheduler>[2]) =>
		chatFromScheduler(buildCoordination(this.coordinationHost), task, opts);
	/** 定时任务唤醒原对话（#1046）。 */
	wakeConversation = (id: string, text: string, opts?: Parameters<typeof wakeConversation>[3]) =>
		wakeConversation(buildCoordination(this.coordinationHost), id, text, opts);
	getConversation = (id: string) => getConversationInfo(this.runtimes, id);
	/** 同一个 cwd 查询，按**持久身份**（转录文件）寻址：运行时 id 只在单个 runtime 内唯一，多客户端同时开着时按 id 查会命中别人的对话。 */
	getConversationBySessionFile = (sessionFile: string) => getConversationInfoBySessionFile(this.runtimes, sessionFile);
	releaseSchedulerClient = (taskId: string): void =>
		releaseSchedulerClient(buildCoordination(this.coordinationHost), taskId);
	scheduledConversationFile = (ownerId: string, convId: string) =>
		findScheduledConversationFile(this.runtimes, ownerId, convId);
	private dispatchBackgroundPageCall = (
		req: import("../contracts/page.js").PageCallRequest,
		signal: { aborted?: boolean },
	) => dispatchBackgroundPageCall(this.runtimes, this.sockets, req, signal, this.options.headlessPageCall);
	openSharedConversation = (
		viewerId: string,
		ownerId: string,
		convId: string,
		send: FrameSender,
		options?: { readOnly?: boolean },
	) => this.sharedViewers.open(viewerId, ownerId, convId, send, this.runtimes, options);
	closeSharedConversation = (viewerId: string) => this.sharedViewers.close(viewerId, this.runtimes);
	sharedConversationTarget = (viewerId: string) => this.sharedViewers.target(viewerId, this.runtimes);
	releaseScheduledConversation = (sessionFile: string) =>
		releaseScheduledConversation(
			this.runtimes,
			this.findSessionOwner(sessionFile),
			(c, r) => this.cleanupClientRuntime(c, r),
			() => this.notifyExternalRunning(),
		);
}
