/**
 * 引擎席位服务（EngineService 的共享脚手架）：一个客户端一个 `UniversalSession`、Socket 计数、
 * 静默/恢复、席位接管、插件钩子与引擎状态投影。
 *
 * 为什么抽出来：`UniversalAgentService`（claude/codex/agy/opencode）与 `DurableAgentService`
 * 本来是两个各自 260+ 行、逐行相同的副本，且**已经分叉出真 bug**——
 * - `detach(clientId, send?)`：universal 在无 `send` 时 dispose + 摘除，durable 永不清理（幽灵席位）；
 * - `applyPluginMarkers()`：durable 是空实现，插件标记变更后 durable 会话不重推设置；
 * - `activeConversations()`：universal 数「有活回合的对话」，durable 数「在跑的席位」（同一席多条对话只算 1）；
 * - `getMessagesOfConversation()` / `getCapabilities()`：durable 干脆没有，history 读取与引擎能力帧拿不到。
 *
 * 现在这些只有一份实现，子类只提供两个差异点：引擎 id（决定 store / plans 文件名）与 `createDriver`。
 *
 * 边界：本类只管**席位**（谁开着、算不算静默、能不能接管），不碰单条对话的状态机（那在 `UniversalSession`）。
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { PlanStore } from "../core/runtime/domains/goals/plan-store.js";
import type { DispatchSession, EngineService } from "../engine-service.js";
import type {
	AgentEngineCapabilities,
	ElsewhereRunning,
	ServerMessage,
	ToolBridgeEngineId,
	UiMessage,
	UiServiceInfo,
} from "../protocol.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import type {
	PluginCommandDef,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
} from "../plugins.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { ClaimStore } from "../claim-store.js";
import { getAppVersion } from "../pkg-info.js";
import { UniversalSessionStore } from "./session-store.js";
import {
	isSeatHeldByOther,
	listSeatElsewhere,
	takeOverSeatConversation,
	type SeatTakeoverDeps,
} from "./seat-takeover.js";
import { UniversalSession } from "./universal-session.js";
import type { BaseAgentDriver } from "./driver-base.js";

export type DriverFactory = (cwd: string) => BaseAgentDriver;

export interface EngineSeatServiceOptions {
	cwd: string;
	dataDir: string;
	agentDir?: string;
	stateStore?: ClientStateStore;
	backgroundTasks?: BackgroundTaskService;
	internalMcpUrl?: () => string | null;
	/** 引擎 id：决定 store 与 plans 文件名（同一 dataDir 下每个引擎各一份）。 */
	engine: ToolBridgeEngineId;
	/** 新建会话用的驱动；`driverFactory` 也用它给子代理/新对话造驱动。 */
	createDriver: DriverFactory;
	/** 还没有任何席位时 `getCapabilities()` 的答复（每个引擎自己的默认能力集）。 */
	capabilities: AgentEngineCapabilities;
}

export abstract class EngineSeatService implements EngineService {
	protected readonly cwd: string;
	protected readonly dataDir: string;
	protected readonly agentDir?: string;
	protected readonly stateStore?: ClientStateStore;
	protected readonly backgroundTasks?: BackgroundTaskService;
	protected readonly internalMcpUrl?: () => string | null;
	protected readonly engine: ToolBridgeEngineId;
	protected readonly driverFactory: DriverFactory;
	protected readonly store: UniversalSessionStore;
	protected readonly planStore: PlanStore;
	protected readonly fallbackCapabilities: AgentEngineCapabilities;
	protected readonly sessions = new Map<string, UniversalSession>();

	private quiesced = false;
	private quiescedSince?: number;
	private socketCount = 0;

	pluginToolsProvider?: (cwd?: string) => unknown[];
	pluginCommandsProvider?: () => PluginCommandDef[];
	/** 定时任务调度存储（宿主单源，`wireEngineHooks` 构造后立刻塞进来）：工具桥接据此装 `schedule`。 */
	schedulerStore?: SchedulerStore;
	/** 并行认领表（全局单源，`wireEngineHooks` 构造后立刻塞进来）：工具桥接据此装 `claim_files`。 */
	claimStore?: ClaimStore;
	/** 跨引擎同项目并行对话查询（宿主聚合所有引擎，`wireEngineHooks` 注入）。 */
	parallelPeersProvider?: (
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	) => Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	onQuit?: () => boolean;
	onRunEvent?: (event: PluginRunEvent) => void;
	onConversationChanged?: () => void;

	constructor(opts: EngineSeatServiceOptions) {
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir;
		this.agentDir = opts.agentDir;
		this.stateStore = opts.stateStore;
		this.backgroundTasks = opts.backgroundTasks;
		this.internalMcpUrl = opts.internalMcpUrl;
		this.engine = opts.engine;
		this.driverFactory = opts.createDriver;
		this.store = new UniversalSessionStore(opts.dataDir, opts.engine);
		this.planStore = new PlanStore({ file: join(opts.dataDir, `plans-${opts.engine}.json`) });
		this.fallbackCapabilities = opts.capabilities;
	}

	async attach(clientId: string, send: (msg: ServerMessage) => void): Promise<DispatchSession> {
		let session = this.sessions.get(clientId);
		if (!session) {
			const effectiveCwd = this.attachCwd(clientId);
			session = new UniversalSession({
				clientId,
				cwd: effectiveCwd,
				dataDir: this.dataDir,
				agentDir: this.agentDir,
				send,
				store: this.store,
				planStore: this.planStore,
				stateStore: this.stateStore,
				driver: this.driverFactory(effectiveCwd),
				driverFactory: this.driverFactory,
				engine: this.engine,
				backgroundTasks: this.backgroundTasks,
				internalMcpUrl: this.internalMcpUrl,
				pluginToolsProvider: (cwd) => this.pluginToolsProvider?.(cwd) ?? [],
				pluginCommandsProvider: () => this.pluginCommandsProvider?.() ?? [],
				onQuit: () => this.onQuit?.() ?? false,
				onRunEvent: (event) => this.onRunEvent?.(event),
				onConversationChanged: () => this.onConversationChanged?.(),
				elsewhere: () => listSeatElsewhere(this.sessions, clientId),
				isHeldElsewhere: (convId) => isSeatHeldByOther(this.sessions, clientId, convId),
				schedulerStore: () => this.schedulerStore,
				claimStore: () => this.claimStore,
				parallelPeersProvider: () => this.parallelPeersProvider,
			});
			this.sessions.set(clientId, session);
		}
		session.attachSink(send);
		return session;
	}

	/** 席位恢复时的 cwd：沿用该客户端上次记住的项目（不存在就回到服务端 cwd）。 */
	private attachCwd(clientId: string): string {
		let effectiveCwd = this.cwd;
		const saved = this.stateStore?.get(clientId);
		if (saved?.lastCwd && saved.lastCwd !== this.cwd) {
			try {
				if (existsSync(saved.lastCwd)) effectiveCwd = saved.lastCwd;
			} catch {}
		}
		if (typeof this.stateStore?.remember === "function") {
			this.stateStore.remember(clientId, effectiveCwd, { promote: false, clearTombstone: false });
		}
		return effectiveCwd;
	}

	/** 无 `send` = 整个席位下线（不只是摘一个 sink）：两个引擎必须同语义，否则会留幽灵会话。 */
	detach(clientId: string, send?: (msg: ServerMessage) => void): void {
		const session = this.sessions.get(clientId);
		if (!session) return;
		if (send) {
			session.detachSink(send);
			return;
		}
		session.dispose();
		this.sessions.delete(clientId);
	}

	get(clientId: string): DispatchSession | undefined {
		return this.sessions.get(clientId);
	}

	holdsConversation(clientId: string, convId: string): boolean {
		return Boolean(
			this.sessions
				.get(clientId)
				?.heldConversations()
				.some((c) => c.id === convId),
		);
	}

	listParallelProjectPeers(
		cwd: string,
		excludeConvId?: string,
		excludeClientId?: string,
	): Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> {
		if (!cwd) return [];
		const targetKey = normalizePathKey(cwd);
		const peers: Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }> = [];
		for (const [cid, session] of this.sessions) {
			const sameClient = excludeClientId !== undefined && cid === excludeClientId;
			for (const conv of session.heldConversations()) {
				if (conv.id === excludeConvId) continue;
				if (normalizePathKey(conv.cwd ?? this.cwd) !== targetKey) continue;
				if (!session.heldConversationStreaming(conv.id)) continue;
				peers.push({
					title: conv.title,
					isSubagent: Boolean(conv.isSubagent),
					sameClient,
				});
			}
		}
		return peers;
	}

	/** 调度 / 宿主要用的对话定位：本引擎内存里没有就返回 `undefined`（不加载、不凭空创建席位）。 */
	getConversation(id: string): { cwd?: string } | undefined {
		for (const session of this.sessions.values()) {
			const conv = session.heldConversations().find((c) => c.id === id);
			if (conv) return { cwd: conv.cwd ?? this.cwd };
		}
		return undefined;
	}

	/**
	 * 定时任务在这个引擎里跑一轮（无头）：建一条正常对话、跑完整一轮、结果留在里面。
	 *
	 * 与 pi 的 `chatFromScheduler` 同契约：返回落点（`conversationId` / `sessionFile`），
	 * 由调度执行器决定要不要记住地址。差别只有一处：通用引擎的持久地址就是对话 id。
	 *
	 * **无头执行一律新建对话**（这就是本引擎的语义，不是漏实现的 `newConversation`）：
	 * 通用引擎没有「按转录恢复一条已关闭对话」这条路，任务自有对话的「有就复用」只发生在
	 * `wakeConversation` 里（引擎重启后按 cwd 载入 store 续上）。所以这里忽略
	 * `newConversation` / `botId`（通用引擎没有 Bot 私聊）：两者都不改变落点。
	 */
	async chatFromScheduler(
		task: {
			id: string;
			name?: string;
			cwd: string;
			prompt: string;
			model?: string;
			thinkingLevel?: string;
		},
		/** `signal` = 预算到点 / 停机：收到就 abort 本轮（与 pi 同口径，别再「只放弃等待」）。 */
		opts: { signal?: AbortSignal } = {},
	): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
		const text = String(task.prompt ?? "");
		if (!text.trim()) return { ok: false, error: "触发指令为空" };
		if (this.quiesced) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
		const cwd = String(task.cwd ?? "").trim();
		try {
			if (!cwd || !statSync(cwd).isDirectory()) throw new Error("not-a-dir");
		} catch {
			return { ok: false, error: `目标项目不存在或不是目录：${cwd || "（空）"}` };
		}
		const safe = String(task.id ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
		const clientId = `scheduler:${safe}`;
		try {
			const cs = await this.attach(clientId, () => {});
			if (cs.cwd !== cwd) await cs.setCwd(cwd);
			const model = String(task.model ?? "").trim();
			if (model) {
				try {
					await cs.setModel(model);
				} catch (err) {
					return { ok: false, error: `切换模型失败（${model}）：${(err as Error).message}` };
				}
			}
			const thinking = String(task.thinkingLevel ?? "").trim();
			if (thinking) {
				try {
					cs.setThinking(thinking);
				} catch (err) {
					return { ok: false, error: `切换思考强度失败（${thinking}）：${(err as Error).message}` };
				}
			}
			// 每次都开一条新的正常对话：通用引擎的会话就是它自己的 id，没有「按转录恢复」这回事。
			// 任务自有对话的复用只走 `wakeConversation`（契约见本方法注释与 `scheduler-executor.ts`）。
			await cs.newChat(undefined, false);
			const conversationId = this.sessions.get(clientId)?.activeConversationId() ?? "";
			const turn = cs.prompt(text);
			const signal = opts.signal;
			if (!signal) {
				await turn;
			} else {
				const stopTurn = (): void => {
					void Promise.resolve(cs.abort?.()).catch(() => {});
				};
				if (signal.aborted) stopTurn();
				else signal.addEventListener("abort", stopTurn, { once: true });
				try {
					await turn;
				} finally {
					signal.removeEventListener("abort", stopTurn);
				}
			}
			return { ok: true, conversationId, sessionFile: conversationId };
		} catch (error) {
			if (opts.signal?.aborted) return { ok: false, error: "本轮已被停止（超时 / 停机）" };
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/**
	 * 定时任务把报告投回「当时那条对话」（与 pi 的 `wakeConversation` 同语义：只说「已受理」；
	 * 等整轮的 `noteConversation` 留给子代理完成通知）。
	 * 只认本引擎**当前持有**的对话：不在内存里就返回 `undefined` 让上层如实转无头执行——
	 * 通用引擎没有按转录重建驱动通道的能力，不能假装能唤醒（#1112）。
	 *
	 * 身份边界：通用引擎的持久地址就是 `conv.id`（快照里 `sessionFile === conv.id`），
	 * 所以传了 `sessionFile` 就必须跟它一致；同一 id 在多个席位里都出现时拒绝（不猜）。
	 */
	async wakeConversation(
		conversationId: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string },
	): Promise<{ ok: boolean; conversationId?: string; error?: string } | undefined> {
		if (!text.trim()) return { ok: false, error: "触发指令为空" };
		if (this.quiesced) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
		const persistent = String(opts?.sessionFile ?? "").trim();
		if (persistent && persistent !== conversationId) {
			return { ok: false, error: `转录地址与对话 id 不一致，拒绝投递（防串台）：${persistent}` };
		}
		const holders = [...this.sessions.values()].filter((session) =>
			session.heldConversations().some((c) => c.id === conversationId),
		);
		if (holders.length > 1) {
			return {
				ok: false,
				error: `对话 id「${conversationId}」在本引擎的 ${holders.length} 个席位里都存在，无法确定是哪一条（防串台）`,
			};
		}
		for (const session of holders) {
			try {
				// 只等「受理」：调度执行器不能挂在整轮上（`noteConversation` 与 pi 一样等整轮）。
				await session.wakeConversation(conversationId, text);
				return { ok: true, conversationId };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		// 没有席位持有不算「对话不存在」：通用引擎的会话存在 store 里，按 cwd 载入就能续上
		//（`UniversalSession` 构造 / `setCwd` 会 listConversations，驱动侧再 `resumeSession`）。
		// 这样「任务自己的对话」在引擎重启后仍然「有就用」，而不是每次新建一条。
		const cwd = String(opts?.cwd ?? "").trim();
		if (cwd) {
			const safe = String(opts?.taskId ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
			const clientId = `scheduler:wake-${safe}`;
			try {
				const cs = await this.attach(clientId, () => {});
				if (cs.cwd !== cwd) await cs.setCwd(cwd);
				const session = this.sessions.get(clientId);
				if (session?.heldConversations().some((c) => c.id === conversationId)) {
					await session.wakeConversation(conversationId, text);
					return { ok: true, conversationId };
				}
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		return undefined;
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		const targetId = opts?.clientId;
		if (targetId) return this.sessions.get(targetId)?.readConversationForPlugins({ clientId: targetId }) ?? null;
		let latest: PluginConversationSnapshot | null = null;
		for (const session of this.sessions.values()) {
			const snap = session.readConversationForPlugins();
			if (snap && !snap.isSubagent && (!latest || snap.at > latest.at)) latest = snap;
		}
		return latest;
	}

	async disposeAll(): Promise<void> {
		for (const session of this.sessions.values()) session.dispose();
		this.sessions.clear();
		await this.store.flush();
	}

	recordInterruptedRuns(): void {}

	/** 引擎内部的跨页会话表：本引擎里别的席位还开着的对话（与 pi 的「另一处」行同一份语义）。 */
	listExternalRunning(excludeClientId: string): ElsewhereRunning[] {
		return listSeatElsewhere(this.sessions, excludeClientId);
	}

	async takeOverConversation(targetId: string, ownerId: string, convId: string): Promise<boolean> {
		return takeOverSeatConversation(this.seatTakeoverDeps(), targetId, ownerId, convId);
	}

	private seatTakeoverDeps(): SeatTakeoverDeps {
		return {
			sessions: this.sessions,
			notifyChanged: (excludeClientId?: string) => {
				for (const [clientId, session] of this.sessions) {
					if (clientId !== excludeClientId) session.republishConversations();
				}
			},
		};
	}

	noteSocketOpen(): void {
		this.socketCount++;
	}

	noteSocketClose(): void {
		this.socketCount = Math.max(0, this.socketCount - 1);
	}

	isQuiesced(): boolean {
		return this.quiesced;
	}

	quiesce(): void {
		this.quiesced = true;
		this.quiescedSince = Date.now();
	}

	unquiesce(): void {
		this.quiesced = false;
		this.quiescedSince = undefined;
	}

	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		return { quiesced: this.quiesced, quiescedSince: this.quiescedSince };
	}

	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
		service: UiServiceInfo | null;
	} {
		return {
			pid: process.pid,
			version: getAppVersion(),
			cwd: this.cwd,
			quiesced: this.quiesced,
			quiescedSince: this.quiescedSince,
			connectedClients: this.socketCount,
			activeConversations: this.activeConversations(),
			pendingMessages: this.pendingMessages(),
			service: null,
		};
	}

	/** 口径只有一个：**有活回合的对话数**（不是「在跑的席位数」——一个席位可以同时跑多条对话）。 */
	activeConversations(): number {
		let count = 0;
		for (const session of this.sessions.values()) count += session.activeConversations();
		return count;
	}

	pendingMessages(): number {
		return 0;
	}

	applyPluginAgentTools(): void {
		for (const session of this.sessions.values()) session.pushSettings();
	}

	applyPluginCommandCatalog(): void {}

	applyPluginMarkers(): void {
		for (const session of this.sessions.values()) session.pushSettings();
	}

	refreshBackgroundServers(): void {
		for (const session of this.sessions.values()) void session.listBgServers();
	}

	async setLocale(clientId: string, locale: string): Promise<void> {
		const session = this.sessions.get(clientId);
		if (session) await session.setLocale(locale);
	}

	getCapabilities(): AgentEngineCapabilities {
		const first = this.sessions.values().next().value;
		return first ? first.getCapabilities() : this.fallbackCapabilities;
	}

	getMessagesOfConversation(convId: string): UiMessage[] | undefined {
		if (!convId) return undefined;
		for (const session of this.sessions.values()) {
			const messages = session.getMessagesOfConversation(convId);
			if (messages !== undefined) return messages;
		}
		const conv = this.store.loadConversation(this.cwd, convId);
		return conv ? [...conv.messages] : undefined;
	}
}
