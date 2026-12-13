import { randomUUID } from "node:crypto";
import type { ClientId, ConversationId } from "../contracts/ids.js";
import type { TurnInput } from "../contracts/session.js";
import { flushConversationAndPeer } from "./host-frames.js";
import type { SessionSurface } from "./session-surface.js";
import { createSessionSurface } from "./session-surface.js";
import { resolveLeadingSessionFile } from "./leading-session.js";
import { emptyView } from "./conversation-handlers.js";
import { createDispatchHandlers } from "./dispatch-handlers.js";
import type { ClientFrames, ClientRuntimeOptions, DispatchAssembly } from "./client-runtime-types.js";
export type { ClientEnvView, ClientFrames, ClientRuntimeOptions, SessionTitleResult } from "./client-runtime-types.js";
import type { ChatModeState } from "../domains/tools/index.js";
import type { TransportPort } from "../contracts/ports.js";
import type { SessionRegistry } from "./session-registry.js";
import type { SnapshotConversationView, SnapshotView } from "../contracts/snapshot-view.js";
import { createDispatchSurfaceAdapter } from "../adapters/wire/index.js";
import type { DispatchSession } from "../engine-service.js";
import type { NativeCliConversation, SandboxInfo, WorktreeInfo } from "../protocol.js";
import { NativeCliConversations, nativeCliConversationOf } from "../domains/native-cli/index.js";
import { ComposerDraftsStore } from "../composer-drafts.js";
import { isCompactionRejection } from "./prompt-parking.js";
import {
	Conversation,
	ConversationRegistry,
	dispatchedConversationOf,
	type ConversationInit,
} from "../kernel/conversation/index.js";
import { buildSnapshotState, createSnapshotProductBuilder, SnapshotPublisher } from "../domains/snapshots/index.js";
import { statsOfSession } from "../adapters/sdk/session-stats.js";
import { TurnRunner, type TurnDeliveryReceipt } from "../domains/turns/index.js";
import type { SessionListScanState } from "../session-list-scan.js";
import { join } from "node:path";
import { CoreEngineNotReadyError } from "../contracts/core-engine-errors.js";
import { ClientTurnLifecycle } from "./turn-lifecycle.js";
import { HistoryRoots } from "./history-roots.js";
import { normalizePathKey } from "../projects-schema.js";
import { projectConversationView } from "./conversation-view.js";
import { deliverStructuredNote, type NoteDeliveryReceipt, type NoteStructured } from "./note-delivery.js";
import { TurnSubmission } from "./turn-submission.js";
export type { NoteDeliveryReceipt, NoteStructured };

/**
 * 一个客户端（浏览器标签）的全部运行态：对话注册表 + 出帧 + 分发表。
 *
 * 分发表本身（每组 handler 的端口拼装 + 对象字面量）在 `dispatch-handlers.ts`：那边是「装配」，
 * 这里是「状态与生命周期」，两者分开才守得住「门面里不写业务」。跨域能力只在这里装配，域之间互不认识。
 */
export class ClientRuntime {
	readonly registry = new ConversationRegistry<Conversation>();
	readonly publisher: SnapshotPublisher;
	readonly turns: TurnRunner;
	private disposed = false;
	private adapter: DispatchSession | undefined;
	private assembly: DispatchAssembly | undefined;
	private frames: ClientFrames | undefined;
	private readonly historyRoots: HistoryRoots;
	private scanState: Map<string, SessionListScanState> | undefined;
	private sessionSurface: SessionSurface | undefined;
	private workspaceCwd: string; // 当前工作区与额外根：换工作区会就地改它们（快照 / 目录类 handler 都现取）。
	private workspaceRoots: readonly string[];
	private worktreeInfo: WorktreeInfo | null = null; // 工作树全貌：工作树域的发布口写它，刷新/删除都从这里读「当前是哪个」。
	/** 沙盒全貌：`null` = 不是沙盒（宿主写）。 */ private sandboxInfo: SandboxInfo | null = null;
	/** 会话列表条数：`sessions` 帧与 `setSessionListLimit` 共读。 */ readonly sessionLimits = new Map<string, number>();
	/** 历史列表扫盘代次：同一项目并发扫盘时，旧帧不能覆盖已经发出的新帧。 */
	private readonly sessionScanGen = new Map<string, { started: number; delivered: number }>();
	private readonly turnLifecycle: ClientTurnLifecycle;
	private readonly turnSubmission: TurnSubmission;
	/** 输入框草稿：不传就按 `dataDir/composer-drafts.json` 建（拿不到 dataDir 才退回 workspace；构造不读盘，首次访问才读）。 */ readonly drafts: ComposerDraftsStore;
	/**
	 * 「消息已受理、这一轮还没真正开始」（老 `conv.promptInFlight`）：`feedTurn` 的 `ensure` 窗口。
	 * 保留判据（`domains/sessions/retain.ts`）与腾位时的 info notice 都读它。
	 */
	private readonly turnInFlight = new Set<string>();
	/** `conversations` 帧出口。 */ readonly pushConversations = () => {
		this.surface().conversations().push();
		this.options.onConversationChanged?.();
		this.options.uiBridge?.()?.refresh?.();
	};
	/** `question_queue` 帧出口。 */ readonly pushQuestionQueue = () => {
		if (this.disposed || !this.options.getQueuedQuestions) return;
		const questions = this.options.getQueuedQuestions();
		this.options.transport.send({ type: "question_queue", questions });
	};

	constructor(readonly options: ClientRuntimeOptions) {
		this.workspaceCwd = options.cwd;
		this.workspaceRoots = options.workspaceRoots ?? [];
		this.historyRoots = new HistoryRoots(
			() => options.stateStore?.()?.dataDir,
			() => this.workspaceCwd,
		);
		this.drafts =
			options.drafts ??
			new ComposerDraftsStore(join(options.stateStore?.()?.dataDir ?? options.cwd, "composer-drafts.json"));
		this.publisher = new SnapshotPublisher({
			transport: options.transport,
			clock: options.clock,
			build: options.builders ?? createSnapshotProductBuilder(() => this.snapshotView()),
		});
		this.turnLifecycle = new ClientTurnLifecycle({
			clock: options.clock,
			registry: this.registry,
			events: options.turnEvents,
			isDisposed: () => this.disposed,
			refreshSessions: (cwd) => this.frames?.refreshSessionsFor?.(cwd) ?? Promise.resolve(),
		});
		this.turns = this.turnLifecycle.runner;
		this.turnSubmission = new TurnSubmission({
			registry: this.registry,
			sessions: options.sessions,
			turns: this.turns,
			publisher: this.publisher,
			transport: options.transport,
			attachments: options.attachments,
			turnInFlight: this.turnInFlight,
			isDisposed: () => this.disposed,
			pushConversations: this.pushConversations,
			createConversation: () => this.createConversation(),
			flushConversation: (conv) => flushConversationAndPeer(this, conv, options.findRuntime),
			onTurnError: options.onTurnError,
		});
	}

	get clientId(): ClientId {
		return this.options.clientId;
	}
	updateClientId(newClientId: ClientId): void {
		this.options.clientId = newClientId;
	}
	get cwd(): string {
		return this.workspaceCwd;
	}
	get roots(): readonly string[] {
		return this.workspaceRoots;
	}
	/** 内核这份 CLI 账：CLI 域与 `conversations` 帧读同一份（组合根建、连接期传进来）。 */
	get nativeCliState(): NativeCliConversations | undefined {
		return this.options.nativeCliState;
	}
	get chatModes(): ChatModeState | undefined {
		return this.options.chatModes;
	}
	get sessions(): SessionRegistry | undefined {
		return this.options.sessions;
	}
	get transport(): TransportPort {
		return this.options.transport;
	}
	getLang(): string {
		return this.options.getLang?.() ?? "zh";
	}
	attachFrames(frames: ClientFrames): void {
		this.frames = frames;
	}
	/** 某个项目的历史列表已被客户端请求过（连接期首推也算），之后回合收尾才自动补推。 */
	readonly noteSessionsRequested = (cwd: string): void => this.turnLifecycle.noteSessionsRequested(cwd);
	/** 连接是否已被换掉 / 卸掉（宿主面据此停止出帧）。 */
	isDisposed(): boolean {
		return this.disposed;
	}
	/** 帧出口：还没 attach 就同步抛（连接期唯一一次装配在 `host-faces`）。 */
	requireFrames(): ClientFrames {
		if (!this.frames) throw new CoreEngineNotReadyError("connect frames");
		return this.frames;
	}
	/** 帧出口：没 attach 就是 `undefined`（只「顺手推一帧」的成员不该因此报错）。 */
	optionalFrames(): ClientFrames | undefined {
		return this.frames;
	}
	/** 工作树全貌（工作树域的发布口写它，快照组帧读它）。 */
	currentWorktreeInfo(): WorktreeInfo | null {
		return this.worktreeInfo;
	}
	setWorktreeInfo(info: WorktreeInfo): void {
		this.worktreeInfo = info;
	}

	/** 会话实体重绑面（换目录 / 切会话 / 沙盒迁移共用一份原语）：装配细节在 session-surface。 */
	surface(): SessionSurface {
		return (this.sessionSurface ??= createSessionSurface({
			clientId: this.options.clientId,
			registry: this.registry,
			...(this.options.sessions ? { sessions: this.options.sessions } : {}),
			store: () => this.options.stateStore?.(),
			transport: () => this.options.transport, // 运行列表帧（`conversations`）的出口：没有它只能算内存态、不出帧。
			workspaceHost: () => this.options.workspaceHost?.(),
			sandbox: () => this.options.sandbox?.(),
			cwd: () => this.workspaceCwd,
			roots: () => this.workspaceRoots,
			setWorkspace: (cwd, roots) => {
				this.workspaceCwd = cwd;
				this.workspaceRoots = roots;
				this.options.onCwdChanged?.(cwd, roots);
			},
			createConversation: (init) => this.newConversation(init),
			frames: this.rebindFrames(),
			onActivated: (id) => {
				this.publisher.switchConversation(id);
				this.options.onConversationChanged?.();
			},
			noteSessionFile: (file, cwd) => this.noteSessionFile(file, cwd),
			hasSentHistoryRow: (file) => this.historyRoots.hasSentHistoryFile(file),
			...(this.options.retainEvidence ? { retainEvidence: (conv) => this.options.retainEvidence?.(conv) ?? {} } : {}),
			turnInFlight: (conversationId) => this.turnInFlight.has(conversationId),
			clock: () => this.options.clock.now(),
			...(this.options.nativeCliState
				? {
						nativeCliOf: (conversationId: ConversationId) => this.nativeCliOf(conversationId),
					}
				: {}),
			...(this.options.isAllowedPath ? { isAllowedPath: this.options.isAllowedPath } : {}),
			...(this.options.hasQuestionOf ? { hasQuestionOf: this.options.hasQuestionOf } : {}),
			...(this.options.elsewhere ? { elsewhere: this.options.elsewhere } : {}),
			...(this.options.findSessionOwner ? { findSessionOwner: this.options.findSessionOwner } : {}),
			...(this.options.takeOverElsewhere ? { takeOverElsewhere: this.options.takeOverElsewhere } : {}),
			notice: (level, text, textEn) => {
				if (this.disposed || this.options.transport.isClosed()) return;
				this.options.transport.send({ type: "notice", level, text, textEn });
			},
			refreshFiles: () => void this.options.files?.()?.listFiles(),
			progress: (kind, target, phase, text, textEn) => {
				if (this.disposed || this.options.transport.isClosed()) return;
				this.options.transport.send({ type: "transition_progress", kind, target, phase, progress: 100, text, textEn });
			},
			isClosed: () => this.disposed || this.options.transport.isClosed(),
		}));
	}

	/** 重绑 / 钉住 / 编辑面共用的帧出口：全量刷一帧 + 会话帧 + 项目帧 + 运行列表帧。 */
	rebindFrames(): {
		flush(forceFull?: boolean): void;
		pushSessions(): void;
		pushProjects(): void;
		pushConversations(): void;
		refreshSessionsFor(cwd: string): Promise<void>;
	} {
		return {
			flush: (forceFull?: boolean) => {
				if (!this.disposed) this.publisher.flush({ forceFull: forceFull ?? true });
			},
			pushSessions: () => {
				if (!this.disposed) void this.frames?.refreshSessions();
			},
			pushProjects: () => {
				if (!this.disposed) void this.frames?.pushProjects();
			},
			pushConversations: () => {
				if (!this.disposed) this.pushConversations();
			},
			refreshSessionsFor: (cwd: string) => this.frames?.refreshSessionsFor?.(cwd) ?? Promise.resolve(),
		};
	}

	noteSessionFile = (file: string | undefined, cwd?: string): void => this.historyRoots.noteSessionFile(file, cwd);
	noteSentHistoryFiles = (cwd: string, files: readonly string[]): boolean => {
		const openFiles = this.registry.list().map((c) => c.meta.sessionFile);
		return this.historyRoots.noteSentHistoryFiles(cwd, files, openFiles);
	};
	/** 历史列表重扫：CLI 转录这种「不是本运行时开出来的会话」也得进列表。 */
	refreshSessions(): void {
		if (!this.disposed) void this.frames?.refreshSessions();
	}

	/** 一条对话的 CLI 投影（运行列表帧用）：登记在 CLI 账上且有宿主端口才给。 */
	nativeCliOf(conversationId: ConversationId): NativeCliConversation | undefined {
		const state = this.options.nativeCliState;
		const port = this.options.nativeCli?.();
		const binding = state?.get(conversationId);
		if (!binding || !port) return undefined;
		try {
			return nativeCliConversationOf({
				port,
				conversationId,
				binding,
				conv: this.registry.get(conversationId),
				fallbackCwd: this.workspaceCwd,
			});
		} catch {
			// 端口没接好（未装配的引擎）时帧要照常出：不因为一次投影失败把整帧打断。
			return undefined;
		}
	}
	/** 当前项目的历史目录；CLI 转录等非本运行时来源也能由此列出。 */
	historyRoot(): string | undefined {
		return this.historyRoots.root();
	}
	/** 任意目标项目的历史目录（侧栏展开非当前项目时也要能扫历史列表）。 */
	historyRootFor(targetCwd: string): string | undefined {
		return this.historyRoots.rootFor(targetCwd);
	}
	/** 历史扫描面（根 + 扁平根时的归属过滤）；`targetCwd` 缺省 = 当前项目。 */
	historyScanFor(targetCwd?: string): { root?: string; matchCwd?: string } {
		return this.historyRoots.resolveFor(targetCwd ?? this.workspaceCwd);
	}
	historyState(): Map<string, SessionListScanState> {
		return (this.scanState ??= new Map());
	}
	/** 开始一次扫盘：返回这一轮的代次（同一项目单调递增）。 */
	beginSessionScan = (cwd: string): number => {
		const key = normalizePathKey(cwd);
		const slot = this.sessionScanGen.get(key) ?? { started: 0, delivered: 0 };
		slot.started += 1;
		this.sessionScanGen.set(key, slot);
		return slot.started;
	};
	/** 这一轮结果还能不能发：更新的那一轮已经把帧发出去之后，旧的就要丢（后到不能覆盖）。 */
	shouldDeliverSessionFrame = (cwd: string, generation: number): boolean => {
		const slot = this.sessionScanGen.get(normalizePathKey(cwd));
		return !slot || generation >= slot.delivered;
	};
	noteSessionFrameDelivered = (cwd: string, generation: number): void => {
		const slot = this.sessionScanGen.get(normalizePathKey(cwd));
		if (slot) slot.delivered = Math.max(slot.delivered, generation);
	};
	/** 连接期那条活动对话该续哪份转录（判据在 `app/leading-session.ts`，这里只给事实）。 */
	leadingSessionFile(): Promise<string | undefined> {
		if (this.disposed) return Promise.resolve(undefined);
		return resolveLeadingSessionFile({
			root: this.historyRoot(),
			cwd: this.workspaceCwd,
			openFiles: () => this.registry.list().map((conv) => conv.meta.sessionFile),
			...(this.options.findSessionOwner ? { findSessionOwner: (file) => this.options.findSessionOwner?.(file) } : {}),
		});
	}
	/** 只注册不激活：候选对话由重绑原语控制何时变成活动对话。 */
	private newConversation(init: Partial<ConversationInit>): Conversation {
		const conv = new Conversation({
			id: init?.id ?? `c-${this.registry.nextSeq()}`,
			kind: init?.kind ?? "user",
			createdAt: init?.createdAt ?? this.options.clock.now(),
			...init,
			clientId: this.options.clientId,
			cwd: init?.cwd ?? this.workspaceCwd,
		});
		this.registry.add(conv);
		this.options.onConversationChanged?.();
		return conv;
	}

	createConversation(init?: Partial<ConversationInit>): Conversation {
		const conv = this.newConversation(init ?? {});
		this.registry.activate(conv.id);
		this.publisher.switchConversation(conv.id);
		return conv;
	}

	/** 预开钉住的会话（连接期恢复运行列表用）：建对话并入列，但不抢走当前激活对话的焦点。 */
	openBackgroundConversation(init: Partial<ConversationInit>): Conversation {
		const conv = this.newConversation(init);
		const convs = this.surface().conversations();
		convs.markListed(conv.id);
		convs.markPrompted(conv.id);
		return conv;
	}

	/**
	 * 建一个「由本对话派生」的对话。**生命周期由调用方表态**（`persist`），本方法不猜：
	 * - 缺省 → `subagent`：一次性运行，会话开在内存里，随父结束，不进历史；
	 * - `persist: true` → `child`：一条普通对话（落项目会话目录、进历史、可续聊）。
	 *
	 * `kind` 与 `ephemeral` 只由 `dispatchedConversationOf` 一起产出，不在这里各写一半。
	 * 为什么必须显式：同一个工厂还被「常驻执行对话」用（`delegate-dispatch`，它要落盘进历史），
	 * 所以「默认落盘」和「默认不落盘」都错——前者往用户历史里倒垃圾（#1135），后者丢执行对话的转录。
	 */
	openChildConversation(init: {
		parentId: string;
		title: string;
		cwd?: string;
		id?: string;
		persist?: boolean;
	}): Conversation {
		const { kind, ephemeral } = dispatchedConversationOf(init.persist);
		const conv = this.newConversation({
			id: init.id ?? `sa-${randomUUID().slice(0, 8)}`,
			kind,
			...(ephemeral ? { ephemeral: true } : {}),
			parentId: init.parentId,
			title: init.title,
			cwd: init.cwd,
		});
		this.surface().conversations().markListed(conv.id);
		this.pushConversations();
		return conv;
	}

	activeConversationId(): string | undefined {
		return this.registry.activeId() || undefined;
	}

	streamingCount(): number {
		return this.registry.list().filter((conv) => conv.phase === "running").length;
	}
	pendingCount(): number {
		return this.registry.list().reduce((sum, conv) => sum + conv.queues.total(), 0);
	}
	/** 设置帧（还没 attach 就不发，等连接期那一次）。 */ readonly pushSettings = () => this.frames?.pushSettings();
	snapshotView(): SnapshotView {
		const conv = this.registry.activeConv();
		return {
			env: {
				// 环境视图每帧现算：装完 pi CLI / 改了设置之后不必重连就能翻真。
				...this.options.env(),
				clientId: this.options.clientId,
				cwd: this.workspaceCwd,
				workspaceRoots: this.workspaceRoots,
				// 沙盒 / 工作树是「跟着 cwd 走」的进程级状态，随每次组帧现取（不在构造期快照）。
				sandbox: this.sandboxInfo,
				worktree: this.worktreeInfo,
			},
			conversation: conv ? this.conversationView(conv) : null,
		};
	}

	snapshotStateFor(convId: string): ReturnType<typeof buildSnapshotState> | undefined {
		const conv = this.registry.get(convId);
		if (!conv) return undefined;
		const view = this.snapshotView();
		return buildSnapshotState(0, view.env, this.conversationView(conv));
	}

	/**
	 * 快照里的对话面 = 域/宿主给的投影 + 内核自己就能答的三项：
	 * `isEphemeral`（聚合根是唯一所有者）、`stats`（会话自己的统计）与 `plan`（计划缓存的投影）。
	 * 合成规则在 `conversation-view.ts`（纯函数，与取料分开）；这里只负责取料。
	 */
	private conversationView(conv: Conversation): SnapshotConversationView {
		return projectConversationView({
			conv,
			hostView: this.options.viewOf?.(conv) ?? emptyView(conv),
			kernelStats: this.sessionStatsOf(conv),
			kernelNativeCli: this.nativeCliOf(conv.id),
			plan: this.options.plans?.()?.getPlan(conv.id, this.options.sessions?.get(conv.id)?.session.sessionId) ?? null,
		});
	}

	private sessionStatsOf(conv: Conversation): SnapshotConversationView["stats"] {
		const opened = this.options.sessions?.get(conv.id);
		return opened
			? statsOfSession(opened.session, this.options.stateStore?.()?.getSettingsSnapshot(this.clientId))
			: undefined;
	}

	handlers(): DispatchSession {
		if (this.adapter) return this.adapter;
		// 每组成员在装配时建一份（`createDispatchHandlers` 只跑一次），之后整表缓存进 `this.adapter`。
		const assembly = (this.assembly ??= createDispatchHandlers(this));
		// 值成员走取值口：换工作区之后 `cwd` / `workspaceRoots` 立即是新值。
		this.adapter = createDispatchSurfaceAdapter(assembly.handlers, () => ({
			cwd: this.workspaceCwd,
			workspaceRoots: this.workspaceRoots,
		}));
		return this.adapter;
	}

	/**
	 * 唯一喂轮出口：当前轮、SDK 实际入队回执和快照刷新由 TurnSubmission 统一处理。
	 */
	async feedTurn(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<void> {
		await this.turnSubmission.submit(input, queue, target);
	}

	/** 删除或撤回队列中的一条后，由同一提交面重建 SDK 两条队列。 */
	async removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void> {
		await this.turnSubmission.removeQueued(kind, text, index, id);
	}

	/** 压缩门开（`compaction_end` / 压缩失败）后排空该对话的排队消息（多条合并成一条）；返回是否排空了一条。 */
	async drainParkedPrompts(conversationId: string): Promise<boolean> {
		return await this.turnSubmission.drainParked(conversationId);
	}

	/**
	 * 把一句系统说明投回指定对话（老实现 `deliverFromOutside`）：带 `structured` 就落一条 custom 消息
	 * （`triggerTurn: false`，不改相位、不烧 token；面板从转录派生，纯文本它读不出来），否则走喂轮出口。
	 * 调用方自己吞投递失败：对话已换代 / 轮次已收尾时不该把「命令已停」的结论顶掉。
	 */
	async noteConversation(conversationId: string, text: string, structured?: NoteStructured): Promise<void> {
		if (this.disposed) return;
		const conv = this.registry.get(conversationId);
		if (!conv) throw new Error(`core: conversation ${conversationId} is no longer available`);
		// 不可接输入的对话显式说出来（#1043）：否则会被调用方的 .catch(() => {}) 吞掉。
		if (!conv.acceptsTurns) throw new Error(`core: note rejected: ${conversationId} is ${conv.phase}`);
		const sessions = this.options.sessions;
		if (!sessions) throw new Error("core: session registry is not wired");
		const opened = await sessions.ensure(conv);
		if (structured) {
			if (!structured.triggerTurn) return await deliverStructuredNote(opened.session, text, structured);
			if (typeof opened.session.sendCustomMessage !== "function") {
				throw new Error("core: this engine cannot append custom messages");
			}
			// 压缩期间只落盘不触发轮次，避免 SDK 拒收 `compaction is in progress`。
			if (conv.compaction) {
				return await deliverStructuredNote(opened.session, text, { ...structured, triggerTurn: false });
			}
			// 正在跑一轮时直接走 steer 插队；空闲态走 TurnRunner 统一管理回合相位与 streaming。
			if (conv.phase === "running") {
				return await deliverStructuredNote(opened.session, text, structured);
			}
			this.turnInFlight.add(conv.id);
			this.pushConversations();
			try {
				await this.turns.startCustom(conv, () => deliverStructuredNote(opened.session, text, structured));
			} catch (error) {
				if (isCompactionRejection(error)) {
					await deliverStructuredNote(opened.session, text, { ...structured, triggerTurn: false });
				} else if (this.options.onTurnError) {
					this.options.onTurnError(conv.id, error);
				} else {
					console.error("[core] structured turn failed:", error);
				}
			} finally {
				this.turnInFlight.delete(conv.id);
				flushConversationAndPeer(this, conv, this.options.findRuntime);
			}
			return;
		}
		// 门态（压缩 / 退役）由 `TurnRunner.deliver()` 统一判，内核不再在这里分叉一次；
		// 门关时这一段文字留在压缩队列里，由 `compaction_end` 的排空点重投。
		const receipt = await this.turns.deliver(conv, opened.session, text, { park: this.parkTurn });
		if (receipt.state === "missed")
			throw new Error(receipt.error ?? `core: note rejected: ${conversationId} is ${conv.phase}`);
	}

	/** `deliver()` 的留队口（门关时唯一的去处）：定时唤醒 / 编辑重问 / 系统旁述共用。 */
	parkTurn = (conversationId: string, input: string | TurnInput): boolean =>
		this.turnSubmission.park(conversationId, input);

	/**
	 * 只等「受理」的投递回执（定时任务唤醒原对话，`wakeConversation` 用）。
	 *
	 * 与 `noteConversation` 的区别只有一处，但很关键：**它不等整轮**。回执来自
	 * `TurnRunner.deliver()`——那一层知道消息到底有没有进去（`started` / `delivered` / `queued` / `missed`），
	 * 而「这一轮跑成什么样」是这条对话自己的事（`onTurnSettled` 报、转录里可见）。
	 *
	 * 旧实现让唤醒方 `Promise.race` 一个**等整轮**的 `noteConversation` 1.5s：这一轮若在 1.5s 内失败
	 * （模型 401 / 引擎秒退 / SDK 拒收），唤醒方拿到的是「投递失败」，上层据此**再跑一遍**——
	 * 同一轮跑两遍（副作用翻倍），自有对话的任务还会被顺手改绑到新建的那条。
	 */
	async deliverNote(conversationId: string, text: string): Promise<NoteDeliveryReceipt> {
		if (this.disposed) return { ok: false, state: "missed", error: "core: client runtime is disposed" };
		const conv = this.registry.get(conversationId);
		if (!conv)
			return { ok: false, state: "missed", error: `core: conversation ${conversationId} is no longer available` };
		// 不可接输入（退役窗口）不是「投递失败」的同义词，但对唤醒方来说结论一样：这一轮进不去。
		if (!conv.acceptsTurns)
			return { ok: false, state: "missed", error: `core: note rejected: ${conversationId} is ${conv.phase}` };
		const sessions = this.options.sessions;
		if (!sessions) return { ok: false, state: "missed", error: "core: session registry is not wired" };
		let opened;
		try {
			opened = await sessions.ensure(conv);
		} catch (error) {
			// 打不开会话 = 消息真的没进去（这里没有「已经喂进去」的可能）。
			return { ok: false, state: "missed", error: String((error as Error)?.message ?? error) };
		}
		let receipt: TurnDeliveryReceipt;
		try {
			receipt = await this.turns.deliver(conv, opened.session, text, { park: this.parkTurn });
		} catch (error) {
			return { ok: false, state: "missed", error: String((error as Error)?.message ?? error) };
		}
		if (receipt.state === "missed")
			return {
				ok: false,
				state: "missed",
				error: receipt.error ?? `core: note rejected: ${conversationId} is ${conv.phase}`,
			};
		return { ok: true, state: receipt.state };
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.turnLifecycle.dispose();
		this.publisher.dispose();
		// bash 中止表：连接断开时把所有在跑的命令真拉死（不留孤儿进程，也不留表项）。
		this.options.bashKills?.abortAll();
		// 每客户端一份的插件端口持有 MCP OAuth 的 attempt 与宿主句柄（`dispose()` 才注销）：断开时必须收口一次。
		this.options.plugins?.()?.dispose?.();
		// UI 桥的挂起表（页面 / 手机 / dialog / overlay）：断开时全部结算，不留永不 settle 的 Promise。
		this.assembly?.dispose();
		this.options.onDispose?.();
		this.options.sessions?.closeAll();
		for (const conv of this.registry.list()) {
			if (conv.acceptsTurns) conv.retire();
			conv.finishRetire();
		}
		this.registry.clearActive();
		// 这个客户端没了，它那份宿主 UI 上下文（widgets / statuses / 挂起 dialog）也到头：
		// 不收的话缓存里的旧上下文会在**同一个 clientId 再连上来时被复用**，而它的
		// `activeConversationId` 闭包指着这个已死的运行时 —— 按会话归属的条目从此全都不可见。
		this.options.uiBridge?.()?.dispose?.();
	}
}
