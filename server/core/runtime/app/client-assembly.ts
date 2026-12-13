import type { ClockPort, TransportPort } from "../contracts/ports.js";
import { isUnattendedClientId } from "../client-id-utils.js";
import type { ModelAdminPort } from "../contracts/model-admin.js";
import type { SettingsStorePort } from "../contracts/settings-store.js";
import type { PluginAgentToolFilter } from "../adapters/tools/plugin-agent-tools.js";
import type { PluginToolsBinder } from "./plugin-tools-binder.js";
import type { GoalRunPort } from "../contracts/goals.js";
import { createGoalRunSinks } from "../domains/goals/index.js";
import { isInsideSessionsDir } from "../session-search.js";
import type { createProjectSource } from "../adapters/state/index.js";
import { createModelMemory } from "../adapters/state/model-memory.js";
import { conversationViewFromSession } from "../adapters/sdk/view.js";
import type { PluginRunEvent, PluginToolEvent } from "../contracts/plugin.js";
import { ChatModeState, PresetState } from "../domains/tools/index.js";
import { NativeCliConversations } from "../domains/native-cli/index.js";
import { conversationPresetViewOf } from "./preset-handlers.js";
import { createPlanStoreFor } from "./goal-handlers.js";
import {
	InteractionInbox,
	createApprovalWaiter,
	createAskUserWaiter,
	type AskUserWaiter,
} from "../domains/interactions/index.js";
import { renameSessionFile } from "../adapters/sdk/session-info.js";
import { createTerminalHost } from "../domains/terminals/index.js";
import type { SubagentRuntime } from "./subagent-runtime.js";
import { DEFAULT_PI_CAPABILITIES } from "../engine-capabilities.js";
import type { ElsewhereRunning, ServerMessage } from "../protocol.js";
import type { SnapshotDeliveryOptions, SnapshotProduct } from "../contracts/snapshot-view.js";
import type { MobileNotificationEvent } from "../mobile-notification-events.js";
import { ClientRuntime } from "./client-runtime.js";
import type { SessionRegistry } from "./session-registry.js";
import { createEngineSessionRegistry } from "./engine-sessions.js";
import { createCommunicationHost } from "./communication-host.js";
import { clearManualCompaction, hasManualCompaction, peekManualCompaction } from "./manual-compaction.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import type { ServerLang } from "../i18n.js";
import { pick } from "../i18n.js";
import { createHostFaces, type HostFaces } from "./host-faces.js";
import { SnapshotHost, type FrameSender } from "./snapshot-host.js";
import { checkHeldSessionNotice } from "./engine-elsewhere.js";
import { BashKills } from "../domains/background/index.js";
import { collectQueuedQuestions } from "./engine-takeover.js";
import type { CoreEngineOptions } from "./core-engine-options.js";
import type { EngineService } from "../engine-service.js";
import type { TranscriptClaims } from "./transcript-claims.js";

const systemClock: ClockPort = {
	now: () => Date.now(),
	after: (ms, fn) => {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
};

/** `session.compact()` 的回包（SDK `CompactionResult` 的窄面）：只用来给用户报一句结果。 */
interface CompactionOutcome {
	tokensBefore?: number;
	estimatedTokensAfter?: number;
}

function formatTokens(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value).toLocaleString() : "";
}

export interface ClientAssemblyContext {
	clientId: string;
	cwd: string;
	options: CoreEngineOptions;
	stateStore: SettingsStorePort;
	projectSource: ReturnType<typeof createProjectSource>;
	pluginTools: PluginToolsBinder;
	deliverTo: (clientId: string, msg: ServerMessage) => void;
	/** 快照的旁路出口：共享会话的观众也是 sink（各自一份基线），宿主把同一份内容转给他们。 */
	forwardSharedSnapshot: (clientId: string, product: SnapshotProduct, options?: SnapshotDeliveryOptions) => void;
	runtimes: Map<string, ClientRuntime>;
	sockets: ReadonlyMap<string, Set<FrameSender>>;
	/** 引擎级转录所有权表：所有 client runtime 共用同一份。 */
	claims: TranscriptClaims;
	askWaiters: Map<string, AskUserWaiter>;
	approvalWaiters?: Map<string, ReturnType<typeof createApprovalWaiter>>;
	modelAdminPort: () => ModelAdminPort | undefined;
	langOf: (clientId: string) => ServerLang;
	setLang: (clientId: string, lang: ServerLang) => void;
	listExternalRunning: (clientId: string) => ElsewhereRunning[];
	notifyExternalRunning: (clientId?: string) => void;
	toolGuard?: EngineService["toolGuard"];
	pluginToolFilter: (cid: string, conv: Conversation) => PluginAgentToolFilter;
	onToolEvent?: ((ev: PluginToolEvent) => void) | undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
	onTurnSettledOffline?: ((clientId: string, runtime: ClientRuntime) => void) | undefined;
	onConversationChanged?: (() => void) | undefined;
	onNotificationEvent?: (event: MobileNotificationEvent) => void | Promise<void>;
	pluginCommandsProvider?: EngineService["pluginCommandsProvider"];
	pluginBgTasksProvider?: EngineService["pluginBgTasksProvider"];
	pluginStopBgTask?: EngineService["pluginStopBgTask"];
	notifyPluginModelChange: (clientId: string, conversationId: string) => void;
	subagentsRegistry?: import("../domains/subagents/registry.js").SubagentRegistry;
	retainEvidence?: (
		clientId: string,
		conversation: Conversation,
	) => Partial<import("../domains/sessions/retain.js").DisplaceRetainFacts>;
	findSessionOwner?: (
		sessionFile: string,
		excludeClientId?: string,
	) =>
		{ title: string; isStreaming: boolean; connected?: boolean; clientId: string; conversationId: string } | undefined;
	/** 别处开着且没在跑 → 过户到本客户端（issue #567 的单写者保护）。 */
	takeOverElsewhere?: (targetClientId: string, owner: { clientId: string; conversationId: string }) => Promise<boolean>;
	checkParallelWork?: (clientId: string, conv: Conversation | undefined) => void;
	fallbackPageCall?: import("../contracts/page.js").PageCallFn;
}

export function assembleClient(ctx: ClientAssemblyContext): {
	runtime: ClientRuntime;
	faces: HostFaces;
	sessions: SessionRegistry;
	deliver: (msg: ServerMessage) => void;
} {
	const { clientId, cwd, options, stateStore } = ctx;
	let runtime!: ClientRuntime;
	let faces!: HostFaces;
	let subagents: SubagentRuntime | undefined;
	let goalPort: GoalRunPort | undefined;

	const deliver = (msg: ServerMessage) => ctx.deliverTo(runtime?.clientId ?? clientId, msg);
	// 快照不走 `deliver`：判定归闸（每个 sink 一份基线），基线跟着运行时走——运行时 dispose 就一起没了。
	const snapshots = new SnapshotHost(
		() => ctx.sockets.get(runtime?.clientId ?? clientId) ?? [],
		(id, product, options) => ctx.forwardSharedSnapshot(id, product, options),
	);
	const transport: TransportPort = {
		send: deliver,
		isClosed: () => !ctx.runtimes.has(runtime?.clientId ?? clientId),
		// clientId 可能被过户重绑（`updateClientId`），所以在这里现取，不在构造期快照。
		publishSnapshot: (product, options) => snapshots.publish(runtime?.clientId ?? clientId, product, options),
	};

	const terminalHost = createTerminalHost({
		transport,
		// 对话尚未登记时返回空串，让 managerFor(conversationId, cliCwd ?? cwd) 的显式 cwd 生效
		cwdOf: (conversationId) => runtime.registry.get(conversationId)?.meta.cwd ?? "",
		lang: () => ctx.langOf(clientId),
		createManager: (input) => {
			const factory = options.terminalManager;
			if (!factory) throw new CoreEngineNotReadyError("terminal.manager");
			return factory(input);
		},
	});

	const chatModes = new ChatModeState();
	// 计划缓存：写（`plan_update` handler）与读（快照投影）共用这一份，否则看板只活在帧里。
	const planStore = createPlanStoreFor(stateStore.dataDir);
	const cliConversations = new NativeCliConversations();
	const presets = new PresetState();
	const bashKills = new BashKills();
	const inbox = new InteractionInbox(() => {});
	const approvalWaiter = createApprovalWaiter({ inbox, transport });
	const askWaiter = createAskUserWaiter({
		inbox,
		transport,
		onChanged: () => {
			runtime.pushQuestionQueue();
			runtime.pushConversations();
			runtime.publisher.flush({ forceFull: true });
			ctx.notifyExternalRunning(clientId);
			for (const r of ctx.runtimes.values()) {
				if (r !== runtime) r.pushQuestionQueue();
			}
		},
	});
	ctx.askWaiters.set(clientId, askWaiter);
	ctx.approvalWaiters?.set(clientId, approvalWaiter);

	/**
	 * 跨对话协作宿主：`communicate` 工具与子代理的 `handoff` 共用同一支（同一份地址表）。
	 * 投递只走 `runtime.noteConversation`（唯一喂轮出口），`escalate` 走 ask 问卷。
	 */
	const communication = createCommunicationHost({
		runtime: () => runtime,
		askUser: (conversationId, questions, signal) => askWaiter.askUser(questions, signal, conversationId),
	});

	/**
	 * 执行排队的模型主动压缩：指令文本是宿主在工具调用时拼好的（压缩保留规范在宿主叶子），
	 * 这里只负责「压 → 开闸 → 续接」。失败必须把门清掉，否则对话永久卡在压缩态。
	 *
	 * 正文单源：请求里的 `summary` 不在这里交给模型，而是留给宿主压缩补丁在 `_runDefaultCompaction`
	 * 里取走（`takePendingCheckpoint`）——取走后 `hasManualCompaction` 为 false，说明这次压缩用的
	 * 就是模型自写的正文，没有另发摘要请求；若自动阈值压缩抢先消费了请求，这里自然什么都不做。
	 *
	 * 立即 + 续接：`compact_context` 的结果带 `terminate`，这一轮在工具返回后就收口，所以这里几毫秒内
	 * 就执行；压完把一句「继续」喂回同一对话，模型在压缩后的上下文里接着干，用户不用再说一句。
	 */
	const runManualCompaction = async (conversationId: string): Promise<void> => {
		const conv = runtime.registry.get(conversationId);
		if (!conv) return;
		const request = peekManualCompaction(conv);
		if (!request) return;
		let session: { compact?: (instructions?: string) => unknown } | undefined;
		let compacted = false;
		try {
			const opened = await sessions.ensure(conv);
			const compact = opened.session.compact;
			if (!compact) throw new Error("this session does not support manual compaction");
			session = opened.session;
			// 保留范围跟着请求走：只作用于这一次压缩，`finally` 还原成设置里的值。
			faces.settingsFrame?.applyCompactionBoundary?.(session, request.keepRecentTokens);
			const result = (await compact.call(opened.session, request.instructions)) as CompactionOutcome | undefined;
			compacted = true;
			const usedCheckpoint = !hasManualCompaction(conv);
			const chars = request.summary?.trim().length ?? 0;
			const from = formatTokens(result?.tokensBefore);
			const to = formatTokens(result?.estimatedTokensAfter);
			runtime.options.transport.send({
				type: "notice",
				level: "info",
				text: usedCheckpoint
					? `AI 自写的上下文正文已生效（${chars.toLocaleString()} 字${from && to ? `，${from} → ${to} tokens` : ""}，未另发摘要请求）`
					: `上下文已压缩${from && to ? `（${from} → ${to} tokens）` : ""}`,
				textEn: usedCheckpoint
					? `The checkpoint the model wrote is now the context (${chars.toLocaleString()} chars${from && to ? `, ${from} → ${to} tokens` : ""}; no extra summarization request)`
					: `Context compacted${from && to ? ` (${from} → ${to} tokens)` : ""}`,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			runtime.options.transport.send({
				type: "notice",
				level: "warning",
				text: `上下文压缩失败：${message}`,
				textEn: `Context compaction failed: ${message}`,
			});
		} finally {
			// 清请求的同时开门：成功路径不再指望 SDK 的 `compaction_end`（它没来就会永久关死）。
			clearManualCompaction(conv, options.pendingCheckpoint);
			if (session) faces.settingsFrame?.applyCompactionBoundary?.(session, undefined);
		}
		// 门开了才能重投压缩期攒下的用户消息：它们在的时候用户的话优先，不再自己续接。
		const drained = await runtime.drainParkedPrompts(conv.id);
		if (compacted && request.resume && !drained) resumeAfterCompaction(conv);
	};

	/**
	 * 压缩后的自动续接：一句「继续」喂回同一对话（唯一喂轮出口）。
	 *
	 * 三种情况不续接：对话已退役 / 客户端已断开（没人看，别烧 token）/ 已经有一轮在跑
	 * （用户压缩期发的消息刚被排空，它优先）。
	 */
	const resumeAfterCompaction = (conv: Conversation): void => {
		const reachable = isUnattendedClientId(runtime.clientId) || (ctx.sockets.get(runtime.clientId)?.size ?? 0) > 0;
		if (!reachable || !conv.acceptsTurns || conv.phase !== "idle") return;
		// `visibleText` 空串：这句的话不参与自动标题（`applyPromptAutoTitle` 读它），模型正文照旧。
		const text = pick(
			ctx.langOf(runtime.clientId),
			"（上下文已压缩）继续：按 checkpoint 的 Next Steps 接着做，不要重述已完成的步骤。",
			"(Context compacted) Continue from the checkpoint's Next Steps; do not restate completed work.",
		);
		void runtime.feedTurn({ text, visibleText: "" }, false, conv).catch((error: unknown) => {
			console.error("[core] compaction resume failed:", error);
		});
	};

	const sessions = createEngineSessionRegistry({
		agentDir: options.agentDir ?? cwd,
		cwd,
		clientId,
		claims: ctx.claims,
		stateStore,
		chatModes,
		presets,
		bashKills,
		subagents: () => subagents,
		askWaiter,
		findAskWaiter: (cid) => ctx.askWaiters.get(cid),
		findApprovalWaiter: (cid) => ctx.approvalWaiters?.get(cid),
		findRuntime: (cid) => ctx.runtimes.get(cid),
		hasClientSocket: (cid) => !isUnattendedClientId(cid) && (ctx.sockets.get(cid)?.size ?? 0) > 0,
		fallbackPageCall: ctx.fallbackPageCall,
		approvalWaiter,
		transport,
		pluginTools: ctx.pluginTools,
		pluginToolFilter: (cid, conv) => ctx.pluginToolFilter(cid, conv),
		toolGuard: () => ctx.toolGuard,
		remoteOpsOf: options.remoteOpsOf,
		langOf: (cid) => ctx.langOf(cid),
		// LSP：诊断查询与 `lsp` 工具定义都从宿主叶子进来（内核不 spawn 语言服务器）。
		lsp: options.lsp,
		// 定义归宿主的工具（schedule / present_files / skill）：实现全在宿主，内核只挂定义。
		hostTools: options.hostTools,
		// 跨对话协作（communicate）：投递走 runtime.noteConversation（唯一喂轮出口），
		// escalate 走 ask 问卷；队列/限额/环检测都在内核单例里。
		communication,
		mcpProjects: options.mcpProjects,
		bots: options.bots,
		getRuntime: () => runtime,
		getFaces: () => faces,
		...(options.compactionMarker ? { compactionMarker: options.compactionMarker } : {}),
		...(options.pendingCheckpoint ? { pendingCheckpoint: options.pendingCheckpoint } : {}),
		onToolEvent: (ev) => ctx.onToolEvent?.(ev),
		onRunEvent: (ev) => ctx.onRunEvent?.(ev),
	});

	// 行内暗号执行面：宿主给了就每轮收口递一次「最后一条 assistant 原文」。
	// 在这之前它只把说明塞进提示词、没人执行——教了却做不到，比不教更糟。
	const markerPort = options.markers?.({
		clientId,
		emit: deliver,
		isDisposed: () => ctx.runtimes.get(clientId) !== runtime,
		lang: () => ctx.langOf(clientId),
	});

	runtime = new ClientRuntime({
		clientId,
		cwd,
		onDispose: () => markerPort?.dispose?.(),
		workspaceRoots: cwd ? stateStore.getWorkspaceRoots(clientId, cwd) : [],
		clock: systemClock,
		transport,
		sessions,
		// 提交面失败（压缩竞态 / 无模型 / 退役窗口）必须让用户看见：前端那条乐观气泡会消失，notice 不会。
		onTurnError: (conversationId, error) => {
			console.error(`[core] turn failed (${conversationId}):`, error);
			if (transport.isClosed()) return;
			const message = error instanceof Error ? error.message : String(error);
			transport.send({
				type: "notice",
				level: "error",
				text: `这一轮出错：${message}`,
				textEn: `Turn failed: ${message}`,
			});
		},
		turnEvents: {
			onStreamingChanged: (conversationId, streaming) => {
				// 开跑 = 「中断后接上的一段」：被掐断（stopped）的子代理 run 重新挂回在跑，
				// 否则一次「插话」就会让父对话先收到一条「已完成」的假回执，而它实际上还在干。
				if (streaming) subagents?.reopen(conversationId, "continuation");
				runtime.pushConversations();
				ctx.notifyExternalRunning(runtime.clientId);
			},
			onTurnSettled: (conversationId, outcome, _at, error) => {
				// 暗号（rename / notify）在这一轮最后一条 assistant 原文上执行；文本惰性取。
				markerPort?.onTurnSettled(conversationId, () => {
					const opened = sessions.get(conversationId);
					return opened?.session.getLastAssistantText?.() ?? "";
				});
				// `aborted`（用户插话 / 停止）不是完成：收口成 stopped，账本写 canceled、不发完成通知。
				subagents?.settle(
					conversationId,
					outcome === "done" ? "done" : outcome === "aborted" ? "stopped" : "failed",
					error === undefined ? undefined : error instanceof Error ? error.message : String(error),
				);
				goalPort?.onTurnSettled?.(conversationId, outcome);
				runtime.pushConversations();
				const settledCwd = runtime.registry.get(conversationId)?.meta.cwd;
				const frames = runtime.optionalFrames();
				if (settledCwd && frames?.refreshSessionsFor) void frames.refreshSessionsFor(settledCwd);
				else runtime.refreshSessions();
				ctx.notifyExternalRunning(runtime.clientId);
				if ((ctx.sockets.get(runtime.clientId)?.size ?? 0) === 0) {
					ctx.onTurnSettledOffline?.(runtime.clientId, runtime);
				}
				// `compact_context` 排队的那次压缩在这里落地：工具在回合中间只能登记，
				// 真压必须等这一轮收口（否则会把当前轮 abort 掉）。
				void runManualCompaction(conversationId);
			},
		},
		goalRun: options.goalRun
			? (hooks) =>
					(goalPort = options.goalRun!(
						createGoalRunSinks({
							runtime,
							sessions,
							resolveModel: (provider, id) => faces.resolveModel(provider, id),
							emit: deliver,
							isDisposed: () => ctx.runtimes.get(runtime.clientId) !== runtime,
							getLang: () => ctx.langOf(runtime.clientId),
							...(hooks?.setPlan ? { setPlan: hooks.setPlan } : {}),
						}),
					))
			: undefined,
		getLang: () => ctx.langOf(runtime.clientId),
		resolveToolApproval: (id, decision, editedParams, reason) =>
			approvalWaiter.resolve(id, decision, editedParams, reason),
		resolveQuestion: (id, answers, cancelled, cancelReason) => askWaiter.answer(id, answers, cancelled, cancelReason),
		answerQuestion: async (id, answers, cancelled, cancelReason) => {
			askWaiter.answer(id, answers, cancelled, cancelReason);
		},
		persistSessionTitle: (sessionFile, title) => renameSessionFile({ sessionFile, title }),
		settingsFrame: () => faces.settingsFrame,
		slashCommands: () => faces.slashCommands,
		attachments: () => faces.attachments,
		files: () => faces.files,
		nativeCli: () => faces.nativeCli,
		bots: () => faces.bots,
		chatMode: () => faces.chatMode,
		presets,
		chatModes,
		presetTranscript: () => faces.presetTranscript,
		nativeCliState: cliConversations,
		toolInfo: () => faces.toolInfo,
		quickAskConversation: () => faces.quickAsk,
		uiBridge: () => faces.uiBridge,
		enginePermissionMode: () => faces.enginePermissionMode,
		plugins: () => faces.plugins,
		background: () => faces.background,
		bashKills,
		scmCommitMessage: () => faces.scmCommitMessage,
		sandbox: () => faces.sandbox,
		stateStore: () => stateStore,
		// 计划缓存：`plan_update` 写它、快照投影读它，必须是同一实例（见 `conversationView`）。
		plans: () => planStore,
		workspaceHost: () => faces.workspaceHost,
		worktree: () => options.worktree?.(),
		commandCwd: () => runtime.registry.activeConv()?.meta.cwd ?? cwd,
		commandsPathOf: options.commandsPathOf,
		releasePendingApprovals: (reason) => approvalWaiter.settleAll("approve", reason),
		modelAdmin: ctx.modelAdminPort(),
		modelMemory: createModelMemory(stateStore),
		resolveModel: (provider, id) => faces.resolveModel(provider, id),
		onCwdChanged: (nextCwd, roots) => {
			ctx.onClientCwdChanged?.(nextCwd, [...roots]);
			void checkHeldSessionNotice(
				ctx.runtimes,
				ctx.sockets,
				options.agentDir ?? nextCwd,
				nextCwd,
				runtime.clientId,
			).then((heldNotice) => {
				if (heldNotice) ctx.deliverTo(runtime.clientId, heldNotice);
			});
		},
		onConversationChanged: () => ctx.onConversationChanged?.(),
		onSessionModelChanged: (conversationId) => {
			const sess = sessions.get(conversationId)?.session;
			if (sess) faces.settingsFrame?.applyCompactionOverrides?.(sess);
			options.onSessionModelChanged?.(clientId, conversationId);
			ctx.notifyPluginModelChange(clientId, conversationId);
		},
		terminalManagerFor: (conversationId) => terminalHost.managerFor(conversationId, cwd),
		isAllowedPath: (target) => isInsideSessionsDir(options.agentDir ?? cwd, target),
		hasQuestionOf: (cid) => askWaiter.pendingForSnapshot(cid).length > 0,
		elsewhere: () => ctx.listExternalRunning(runtime.clientId),
		getQueuedQuestions: () => collectQueuedQuestions(ctx.runtimes, ctx.askWaiters, runtime.clientId),
		findRuntime: (cid) => ctx.runtimes.get(cid),
		...(ctx.retainEvidence ? { retainEvidence: (conv) => ctx.retainEvidence!(runtime.clientId, conv) } : {}),
		// 截断历史的定时任务取消口：宿主 `SchedulerStore.cancelUnstartedFromCalls`（#966）经这一支进域层。
		...(options.cancelDiscardedSchedules
			? { cancelDiscardedSchedules: (input) => options.cancelDiscardedSchedules!(input) }
			: {}),
		findSessionOwner: (target) => ctx.findSessionOwner?.(target, runtime.clientId),
		...(ctx.takeOverElsewhere ? { takeOverElsewhere: (owner) => ctx.takeOverElsewhere!(clientId, owner) } : {}),
		checkParallelWork: (conv) => ctx.checkParallelWork?.(runtime.clientId, conv),
		viewOf: (conv) => {
			const actionSuggestions = markerPort?.actionsOf?.(conv.id);
			return {
				...conversationViewFromSession(conv, sessions.get(conv.id)?.session),
				// `[[action:suggest:…]]` 的产物：与正文同源，每次出帧都要带上（快照整体替换 state）。
				...(actionSuggestions?.length ? { actionSuggestions } : {}),
				planMode: chatModes.planModeOf(conv.id),
				delegateMode: chatModes.delegateModeOf(conv.id),
				delegateConvId: chatModes.delegateConvIdOf(conv.id),
				...conversationPresetViewOf({
					conversationId: conv.id,
					queued: conv.queues.total(),
					session: sessions.get(conv.id)?.session,
					settings: stateStore.getSettingsSnapshot(runtime.clientId),
					presets,
					chatModes,
					lang: ctx.langOf(runtime.clientId),
				}),
				pendingApprovals: approvalWaiter.pendingForSnapshot(conv.id),
				pendingQuestion: askWaiter.pendingForSnapshot(conv.id)[0]
					? {
							id: askWaiter.pendingForSnapshot(conv.id)[0].id,
							questions: askWaiter.pendingForSnapshot(conv.id)[0].questions,
							conversationId: conv.id,
							conversationTitle: conv.meta.title,
						}
					: null,
				bot: conv.meta.botId ? { id: conv.meta.botId, name: conv.meta.botName ?? conv.meta.botId } : null,
			};
		},
		env: () => ({
			settingsVersion: stateStore.getSettingsVersion(),
			piConfigured: faces.uiBridge?.probe().piConfigured ?? false,
			piAgentInstalled: faces.uiBridge?.probe().piAgentInstalled ?? false,
			capabilities: DEFAULT_PI_CAPABILITIES,
		}),
	});

	faces = createHostFaces({
		settingsFrame: options.settingsFrame,
		slashCommands: options.slashCommands,
		// 附件面：宿主解析/落盘/`<file>` 旁注全在 `server/attachments.ts`，这里漏一行 = 附件静默不发。
		attachments: options.attachments,
		files: options.files,
		plugins: options.plugins,
		background: options.background,
		sandbox: options.sandbox,
		workspaceHost: options.workspaceHost,
		nativeCli: options.nativeCli,
		terminalBash: options.terminalBash,
		bots: options.bots,
		chatMode: options.chatMode,
		// 会话级权限预设 / 模式开关的转录面（`permission/preset`、`plan/mode` 条目）：与 `chatMode` 同一棵树。
		presetTranscript: options.presetTranscript,
		// SCM 提交信息面：**这张表就是宿主面的总闸**，漏一行 = 端口永远 undefined（`scmGenCommitMessage` 恒抛）。
		scmCommitMessage: options.scmCommitMessage,
		toolInfo: options.toolInfo,
		quickAsk: options.quickAsk,
		uiBridge: options.uiBridge,
		enginePermissionMode: options.enginePermissionMode,
		subagentsRegistry: ctx.subagentsRegistry,
		communication,
		getRuntimes: () => ctx.runtimes.values(),
		findRuntime: (cid: string) => ctx.runtimes.get(cid),
		clientId,
		cwd,
		agentDir: options.agentDir ?? cwd,
		transport,
		runtime,
		sessions,
		terminalHost,
		stateStore,
		projectSource: ctx.projectSource,
		langOf: () => ctx.langOf(runtime.clientId),
		setLang: (next) => ctx.setLang(runtime.clientId, next),
		isDisposed: () => ctx.runtimes.get(runtime.clientId) !== runtime,
		applyChatMode: (kind, enabled, conversationId) => {
			chatModes.setMode(kind, enabled, conversationId);
			// 模式是门控的输入（计划模式剔写工具）：拨完开关必须重放，否则「快照说计划模式、活跃集里写工具还在」。
			if (conversationId) sessions.replayToolGating(conversationId);
		},
		notifyMobile: (event) => void ctx.onNotificationEvent?.(event),
		...(ctx.pluginCommandsProvider ? { pluginCommands: () => ctx.pluginCommandsProvider?.() ?? [] } : {}),
		...(ctx.pluginBgTasksProvider ? { pluginTasks: () => ctx.pluginBgTasksProvider?.() ?? [] } : {}),
		...(ctx.pluginStopBgTask ? { stopBgTask: (taskId: string) => ctx.pluginStopBgTask?.(taskId) ?? false } : {}),
	});
	subagents = faces.subagents;

	return { runtime, faces, sessions, deliver };
}
