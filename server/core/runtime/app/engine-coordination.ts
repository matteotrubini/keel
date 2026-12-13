import { existsSync, statSync } from "node:fs";
import type { ClientRuntime } from "./client-runtime.js";
import type { FrameSender } from "./core-engine.js";
import type { Conversation } from "../kernel/conversation/index.js";
import type { DispatchSession } from "../engine-service.js";
import type { ServerMessage } from "../protocol.js";
import { findSessionOwner as findElsewhereSessionOwner } from "./engine-elsewhere.js";
import { normalizePathKey } from "../projects-schema.js";
import type { TranscriptClaims } from "./transcript-claims.js";

/**
 * 转录占用查询：**单源在 `app/engine-elsewhere.ts`**（它同时是 `listExternalRunning` /
 * `checkHeldSessionNotice` 的判据来源）。这里是面向 dispatch 端口的命名适配，不另有一套判据：
 *
 * - `connected` 必须一并透出：连接期「最近那份转录被别人开着（即使对方空闲）就落空白对话」、
 *   切工作区恢复、`switchSession` 撞上「别处开着」三处都靠它区分「在线持有」与「离线残骸」。
 * - **不跳过离线持有方**：断线但这一轮还在跑的那条对话依旧是有主的，碰它就是两个写者
 *   （老 `agent-service-daemon.ts:758` 同一口径：任何持有者都返回，只标 connected）。
 * - `clientId` / `conversationId` 是过户地址（issue #567）。
 */
export function findSessionOwner(
	runtimes: Map<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	sessionFile: string,
	excludeClientId?: string,
): { title: string; isStreaming: boolean; connected: boolean; clientId: string; conversationId: string } | undefined {
	const owner = findElsewhereSessionOwner(runtimes, sockets, sessionFile, excludeClientId ?? "");
	if (!owner) return undefined;
	return {
		title: owner.title,
		isStreaming: owner.isStreaming,
		connected: owner.connected,
		clientId: owner.ownerId,
		conversationId: owner.conversationId,
	};
}

/**
 * 占用查询的权威入口：先问引擎级 claim 表（同一份转录只有一个持有者），再退回运行时扫描。
 * 退回只为兼容「claim 表之前就打开的会话」；新会话一律在 `SessionRegistry.ensure` 里登记。
 */
export function findSessionOwnerWithClaims(
	runtimes: Map<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	claims: TranscriptClaims,
	sessionFile: string,
	excludeClientId?: string,
): { title: string; isStreaming: boolean; connected: boolean; clientId: string; conversationId: string } | undefined {
	const owner = claims.ownerOf(sessionFile);
	if (owner) {
		if (excludeClientId && owner.clientId === excludeClientId) return undefined;
		const runtime = runtimes.get(owner.clientId);
		const conv = runtime?.registry.get(owner.conversationId);
		if (conv && conv.meta.sessionFile && normalizePathKey(conv.meta.sessionFile) === normalizePathKey(sessionFile)) {
			return {
				title: conv.meta.title,
				isStreaming: conv.phase === "running",
				connected: (sockets.get(owner.clientId)?.size ?? 0) > 0,
				clientId: owner.clientId,
				conversationId: owner.conversationId,
			};
		}
		// 持有方已经不在（运行时被拆 / 转录改名）：清掉残骸，退回扫描。
		claims.release(sessionFile, owner);
	}
	return findSessionOwner(runtimes, sockets, sessionFile, excludeClientId);
}

export interface ParallelProjectPeer {
	clientId: string;
	convId: string;
	title: string;
	isSubagent: boolean;
	sameClient: boolean;
}

/**
 * 列出同一工作目录下正在运行的并行对话（按 `convId` 排除自身，不再按 `clientId` 漏掉同窗口并发）。
 * 跨客户端仅纳入在线连接；同客户端内的多对话与子代理直接纳入。
 */
export function listParallelProjectPeers(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	targetCwd: string,
	excludeConvId?: string,
	excludeClientId?: string,
): ParallelProjectPeer[] {
	if (!targetCwd) return [];
	const targetKey = normalizePathKey(targetCwd);
	const peers: ParallelProjectPeer[] = [];
	for (const [cid, rt] of runtimes) {
		const sameClient = excludeClientId !== undefined && cid === excludeClientId;
		if (!sameClient && (sockets.get(cid)?.size ?? 0) === 0) continue;
		for (const other of rt.registry.list()) {
			if (other.id === excludeConvId) continue;
			if (!other.meta.cwd || normalizePathKey(other.meta.cwd) !== targetKey || other.phase !== "running") continue;
			peers.push({
				clientId: cid,
				convId: other.id,
				title: other.meta.title,
				isSubagent: other.meta.kind === "subagent",
				sameClient,
			});
		}
	}
	return peers;
}

export function checkParallelWork(
	deps: {
		runtimes: Map<string, ClientRuntime>;
		sockets: ReadonlyMap<string, Set<FrameSender>>;
		deliverTo: (clientId: string, msg: ServerMessage) => void;
		externalPeers?: Array<{ title: string; isSubagent?: boolean; sameClient?: boolean }>;
	},
	clientId: string,
	conv: Conversation | undefined,
	enabled = true,
): void {
	if (!enabled || !conv || !conv.meta.cwd) return;
	const localPeers = listParallelProjectPeers(deps.runtimes, deps.sockets, conv.meta.cwd, conv.id, clientId);
	const extPeers = deps.externalPeers ?? [];
	const totalPeers = localPeers.length + extPeers.length;
	if (totalPeers === 0) return;
	const shown = [
		...localPeers.map((o) =>
			o.sameClient ? (o.isSubagent ? `本窗口子代理「${o.title}」` : `本窗口「${o.title}」`) : `另一处「${o.title}」`,
		),
		...extPeers.map((o) => (o.isSubagent ? `另一引擎子代理「${o.title}」` : `另一引擎「${o.title}」`)),
	]
		.slice(0, 3)
		.join("、");
	const more = totalPeers > 3 ? `等 ${totalPeers} 处` : "";
	deps.deliverTo(clientId, {
		type: "notice",
		level: "info",
		text: `同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
		textEn: `Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
	});
	const notifiedClients = new Set<string>();
	for (const other of localPeers) {
		if (other.sameClient || notifiedClients.has(other.clientId)) continue;
		notifiedClients.add(other.clientId);
		deps.deliverTo(other.clientId, {
			type: "notice",
			level: "info",
			text: `同项目并行提醒：另一处在「${conv.meta.cwd}」开始了对话（「${conv.meta.title}」），可能与你正在跑的任务并行改动同一项目。`,
			textEn: `Parallel-work notice: another window started a conversation ("${conv.meta.title}") in "${conv.meta.cwd}", possibly editing the same project in parallel with your running task.`,
		});
	}
}

/**
 * 定时任务 / 并行提醒要的那份**自理面**：门面只透出这几个动作与三张表，私有账不外泄。
 *
 * 这一份是「协调层」（调度器投递、唤醒、并行提醒）在门面里唯一的入口：
 * 门面自己只需实现 `CoordinationHost`，下面两个函数就不再需要它知道门面内部长什么样。
 */
export interface CoordinationHost {
	isQuiesced(): boolean;
	attach(clientId: string, send: FrameSender): Promise<DispatchSession>;
	runtimes: Map<string, ClientRuntime>;
	sockets: ReadonlyMap<string, Set<FrameSender>>;
	deliverTo(clientId: string, msg: ServerMessage): void;
	clearOffline(clientId: string): void;
	cleanupRuntime(clientId: string, runtime: ClientRuntime): void;
	notifyExternalRunning(clientId?: string): void;
	/** 设置里「同项目并行提醒」开关（缺省 = 开）。 */
	parallelReminderEnabled(clientId: string): boolean;
	/** 另一个引擎里同项目的并行运行者（由组合根装上的钩子提供，没装就没有）。 */
	externalParallelPeers?(cwd: string, convId: string, clientId: string): ExternalParallelPeer[] | undefined;
	/** 这个转录文件是不是本引擎写下的（定时任务按转录恢复前的身份边界）。 */
	ownsSessionFile?(sessionFile: string): boolean;
}

/** 另一个引擎报上来的并行者：`checkParallelWork` 只认这三样（`clientId` / `convId` 不在本引擎账上）。 */
export type ExternalParallelPeer = { title: string; isSubagent?: boolean; sameClient?: boolean };

/** 把门面的自理面转成 `chatFromScheduler` / `wakeConversation` / `releaseSchedulerClient` 要的依赖。 */
export function buildCoordination(host: CoordinationHost) {
	return {
		isQuiesced: () => host.isQuiesced(),
		attach: (clientId: string, send: FrameSender) => host.attach(clientId, send),
		runtimes: host.runtimes,
		sockets: host.sockets,
		clearOffline: (clientId: string) => host.clearOffline(clientId),
		cleanupRuntime: (clientId: string, runtime: ClientRuntime) => host.cleanupRuntime(clientId, runtime),
		notifyExternalRunning: () => host.notifyExternalRunning(),
		...(host.ownsSessionFile ? { ownsSessionFile: (file: string) => host.ownsSessionFile!(file) } : {}),
	};
}

/**
 * 门面的并行提醒包装（老 `CoreEngine.checkParallelWork`）：先把「开关 + 另一引擎的并行者」问出来，
 * 再交给 `checkParallelWork` 统一出帧（判据与文案全在那一处，这里只负责取数）。
 */
export function notifyParallelWork(host: CoordinationHost, clientId: string, conv: Conversation | undefined): void {
	const enabled = host.parallelReminderEnabled(clientId);
	const externalPeers =
		enabled && conv?.meta.cwd ? host.externalParallelPeers?.(conv.meta.cwd, conv.id, clientId) : undefined;
	checkParallelWork(
		{
			runtimes: host.runtimes,
			sockets: host.sockets,
			deliverTo: (cid, msg) => host.deliverTo(cid, msg),
			...(externalPeers ? { externalPeers } : {}),
		},
		clientId,
		conv,
		enabled,
	);
}

export async function chatFromScheduler(
	deps: {
		isQuiesced: () => boolean;
		attach: (clientId: string, send: FrameSender) => Promise<DispatchSession>;
		runtimes: Map<string, ClientRuntime>;
	},
	task: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
		botId?: string;
		/** 每次运行新建一条对话（不用任务自己那条）。 */
		newConversation?: boolean;
	},
	/**
	 * `signal` = 预算到点 / 停机：收到就 abort 本轮。
	 *
	 * 只 abort 信号而不停轮次，等于「调度器自己不等了」——执行器那边却被记成失败，
	 * 下一轮还照样开，同一任务就会两轮同实在飞。所以能停就得真停。
	 */
	opts: { signal?: AbortSignal } = {},
): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
	const safe = String(task.id ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	const clientId = `scheduler:${safe}`;
	const text = String(task.prompt ?? "");
	if (!text.trim()) return { ok: false, error: "触发指令为空" };
	if (deps.isQuiesced()) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
	const cwd = String(task.cwd ?? "").trim();
	try {
		if (!cwd || !statSync(cwd).isDirectory()) throw new Error("not-a-dir");
	} catch {
		return { ok: false, error: `目标项目不存在或不是目录：${cwd || "（空）"}` };
	}
	try {
		const cs = await deps.attach(clientId, () => {});
		if (cs.cwd !== cwd) await cs.setCwd(cwd);
		const runtime = deps.runtimes.get(clientId);
		if (!runtime) return { ok: false, error: "无法为定时任务建立执行通道" };
		const botId = String(task.botId ?? "").trim();
		if (botId) {
			await cs.newChat(undefined, false, undefined, true, botId);
		} else if (task.newConversation) {
			// 可选：每次运行都新开一条正常对话（id 仍然全局唯一），结果各留在各自那条里。
			const fresh = runtime.openBackgroundConversation({
				id: `sched-${safe}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
				cwd,
			});
			runtime.registry.activate(fresh.id);
		} else {
			// 任务**自己的对话**：id 全局唯一且稳定（`sched-<taskId>`），不用每个 runtime 都从头数的 `c-N`。
			// 规则就是一句话：有就用，没有就新建。第二次跑、重启后跑，都落回同一条。
			const ownId = `sched-${safe}`;
			const cached = runtime.registry.get(ownId);
			// 转录被删了 = 这条对话已经不在了（「没有」）：换一条新的，别对着一个空壳反复失败。
			const gone = Boolean(cached?.meta.sessionFile && !existsSync(cached.meta.sessionFile));
			const own = gone
				? runtime.openBackgroundConversation({ id: `${ownId}-${Date.now().toString(36)}`, cwd })
				: (cached ?? runtime.openBackgroundConversation({ id: ownId, cwd }));
			runtime.registry.activate(own.id);
		}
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
		const conv = runtime.registry.activeConv();
		// 最后一道闸（防串台）：无头执行只允许落在**目标项目**的对话里。真出现「活动对话是别人的」
		// （续最近一份 / 恢复最近会话之类的回归），这里 fail-closed，绝不把报告写进那个对话。
		if (conv?.meta.cwd && normalizePathKey(conv.meta.cwd) !== normalizePathKey(cwd)) {
			return {
				ok: false,
				error: `执行对话不在目标项目（${conv.meta.cwd} ≠ ${cwd}），已拒绝在别的对话里执行`,
			};
		}
		const conversationId = conv?.id ?? "";
		const taskTitle = (task.name || "").trim() || (text.length > 30 ? text.slice(0, 30) : text);
		if (conversationId && taskTitle && conv) {
			// 正常对话的正常标题：走 `rename`（不是裸改 meta），跑完后写进转录，历史里就叫这个名字。
			conv.rename(taskTitle, Date.now());
		}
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
		const sessionFile = conv?.meta.sessionFile;
		if (sessionFile && taskTitle) {
			try {
				await runtime.options.persistSessionTitle?.(sessionFile, taskTitle);
			} catch {}
		}
		return { ok: true, conversationId, sessionFile };
	} catch (err) {
		if (opts.signal?.aborted) return { ok: false, error: "本轮已被停止（超时 / 停机）" };
		return { ok: false, error: (err as Error).message };
	}
}

export function releaseSchedulerClient(
	deps: {
		runtimes: Map<string, ClientRuntime>;
		clearOffline: (clientId: string) => void;
		notifyExternalRunning: () => void;
		cleanupRuntime?: (clientId: string, runtime: ClientRuntime) => void;
	},
	taskId: string,
): void {
	const safe = String(taskId ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "task";
	for (const clientId of [`scheduler:${safe}`, `scheduler:wake-${safe}`]) {
		const rt = deps.runtimes.get(clientId);
		if (!rt) continue;
		if (deps.cleanupRuntime) {
			deps.cleanupRuntime(clientId, rt);
		} else {
			deps.runtimes.delete(clientId);
			deps.clearOffline(clientId);
			rt.dispose();
		}
	}
	deps.notifyExternalRunning();
}

/** 目标对话的当前 cwd（定时任务材料跨 cwd 时先暂存用）：按对话 id 跨运行时查。 */
export function getConversationInfo(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	conversationId: string,
): { cwd?: string } | undefined {
	for (const runtime of runtimes.values()) {
		const conv = runtime.registry.get(conversationId);
		if (conv) return { cwd: conv.meta.cwd };
	}
	return undefined;
}

/**
 * 同一个 cwd 查询，但按**持久身份**（转录文件）寻址。
 *
 * 为什么必须有这一份：运行时对话 id（`c-1` / `c-2`）只在**单个 runtime 内**唯一，每个客户端都从头数。
 * 定时任务存的 `conversationId` 只是「当时那条对话在本进程里的编号」，多标签页同时开着时，
 * 按 id 查会命中**另一个客户端的另一条对话**——材料就会被搬进别人项目的目录里，
 * 而真正的投递（按转录寻址）落在原对话，两边对不上。
 * 与 `wakeConversation` 同一口径：有转录就只认转录。
 */
export function getConversationInfoBySessionFile(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sessionFile: string,
): { cwd?: string; conversationId?: string } | undefined {
	const file = String(sessionFile ?? "").trim();
	if (!file) return undefined;
	for (const runtime of runtimes.values()) {
		const conv = runtime.registry.bySessionFile(file);
		if (conv) return { cwd: conv.meta.cwd, conversationId: conv.id };
	}
	return undefined;
}

export interface WakeReceipt {
	ok: boolean;
	conversationId?: string;
	sessionFile?: string;
	resumed?: boolean;
	error?: string;
}

/**
 * 把一段文字投回「原对话」（定时任务触发，#1046）。三步，不允许换成别的对话：
 *
 * 1. 有活着的持有者（按转录文件或对话 id 命中）→ `deliverNote`（轮次在跑就 steer，否则起一轮）；
 * 2. 没有持有者但给了转录 → 用 `scheduler:wake-<taskId>` 这个合成客户端按转录恢复后再投；
 * 3. 都不行才回 `ok:false`，由上层照旧转无头执行（warning 提示保留）。
 *
 * 投递只等「受理」，**不等这一轮跑完**：回执直接取 `ClientRuntime.deliverNote()`（`TurnRunner.deliver()`
 * 的 `started` / `delivered` / `queued` / `missed`），所以既不会把执行器挂在几分钟的回合上，
 * 也不会把「投进去了但这一轮失败了」误报成「没投进去」（那会让上层同一轮再跑一遍）。
 */
export async function wakeConversation(
	deps: {
		isQuiesced: () => boolean;
		attach: (clientId: string, send: FrameSender) => Promise<DispatchSession>;
		runtimes: Map<string, ClientRuntime>;
		sockets: ReadonlyMap<string, Set<FrameSender>>;
		/**
		 * 这个转录文件是不是本引擎写的（缺省 = 不判断，老装配/单测不受影响）。
		 * 有了它，「按转录恢复」就不会把别的引擎的会话当自己的开起来（#959 之后剩下的串台口）。
		 */
		ownsSessionFile?: (sessionFile: string) => boolean;
	},
	conversationId: string,
	text: string,
	opts: { sessionFile?: string; cwd?: string; taskId?: string } = {},
): Promise<WakeReceipt> {
	if (!text.trim()) return { ok: false, error: "触发指令为空" };
	if (deps.isQuiesced()) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };
	const settle = async (runtime: ClientRuntime, conv: Conversation, resumed: boolean): Promise<WakeReceipt> => {
		// 投递回执来自**投递口本身**（`deliverNote` → `TurnRunner.deliver()`）：
		// 它回答「消息进去了吗」，不回答「这一轮跑完了吗」。旧实现在这里 race 一个**等整轮**的
		// `noteConversation` 1.5s：那一轮若在 1.5s 内失败（模型 401 / 引擎秒退 / SDK 拒收），
		// 这里回 `ok:false`，上层（`scheduler-delivery`）就会把同一轮**再跑一遍**（副作用翻倍，
		// 自有对话的任务还会被改绑到新建的那条）。「投递成功 ≠ 这一轮跑过」——收尾只由 `onTurnSettled` 报。
		const receipt = await runtime.deliverNote(conv.id, text);
		if (!receipt.ok) return { ok: false, error: receipt.error ?? "投递被拒绝" };
		return {
			ok: true,
			conversationId: conv.id,
			...(conv.meta.sessionFile ? { sessionFile: conv.meta.sessionFile } : {}),
			...(resumed ? { resumed: true } : {}),
		};
	};
	const sessionFile = String(opts.sessionFile ?? "").trim();
	if (sessionFile && deps.ownsSessionFile && !deps.ownsSessionFile(sessionFile)) {
		// 身份边界：不属于本引擎的转录，本引擎既不能投也不能按它恢复（否则会把别人的会话开起来）。
		return { ok: false, error: `转录文件不属于本引擎，拒绝在其上恢复对话：${sessionFile}` };
	}
	// 1. 活持有者：先按转录，再按对话 id（老任务只存了运行时 id）。
	const owner = sessionFile ? findElsewhereSessionOwner(deps.runtimes, deps.sockets, sessionFile, "") : null;
	if (owner) {
		const runtime = deps.runtimes.get(owner.ownerId);
		const conv = runtime?.registry.get(owner.conversationId);
		if (runtime && conv) return settle(runtime, conv, false);
	}
	if (!sessionFile) {
		// 运行时 id 只在单个 runtime 内唯一（`c-1` / `c-2` 这种短 id 每个客户端都会从头数）：
		// 不唯一时宁可如实失败（上层转无头执行），也不能挑第一条算「大概就是它」。
		const matches: Array<{ runtime: ClientRuntime; conv: Conversation }> = [];
		for (const runtime of deps.runtimes.values()) {
			const conv = runtime.registry.get(conversationId);
			if (conv) matches.push({ runtime, conv });
		}
		if (matches.length > 1) {
			return {
				ok: false,
				error: `对话 id「${conversationId}」在本引擎的 ${matches.length} 个客户端里都存在，没有转录文件无法确定是哪一条（防串台）；请在定时任务面板重新绑定原对话`,
			};
		}
		if (matches.length === 1) return settle(matches[0].runtime, matches[0].conv, false);
		return { ok: false, error: "原对话已不在运行中，也没有记录转录文件" };
	}
	// 2. 没有持有者：按转录恢复。
	try {
		if (!existsSync(sessionFile)) return { ok: false, error: `转录文件不存在：${sessionFile}` };
		const safe = String(opts.taskId ?? "task").replace(/[^A-Za-z0-9_-]/g, "") || "task";
		const clientId = `scheduler:wake-${safe}`;
		const cwd = String(opts.cwd ?? "").trim();
		const cs = await deps.attach(clientId, () => {});
		if (cwd && cs.cwd !== cwd) await cs.setCwd(cwd);
		const runtime = deps.runtimes.get(clientId);
		if (!runtime) return { ok: false, error: "无法为定时任务建立恢复通道" };
		const conv = runtime.registry.bySessionFile(sessionFile) ?? runtime.openBackgroundConversation({ sessionFile });
		return await settle(runtime, conv, true);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
