/**
 * 定时任务的**公开入口**（barrel）与**状态机**。
 *
 * 三层各管一件事，都从这里对外：
 * - `scheduler-model.ts`：类型 / 校验归一 / 槽位数学 / 等待预算（纯函数，无 IO）；
 * - `scheduler-persistence.ts`：SQLite 表结构、迁移、行合并（只认「一张表怎么读写」）；
 * - 本文件：`SchedulerStore` —— 何时触发、跑成什么样、下一轮什么时候来。
 *
 * 状态机的唯一相位真相（#1180）：
 * - `running` = 这一轮的工作还没结束（**不是**「调度器还在等」）：预算到点只请求停止，槽位跟着工作释放；
 * - `occurrence` = 在飞运行的身份（只有 `fire` / `recordRun` 能写）：重启对账用它补一条「结果未知」
 *   的终态记录（不能只清身份，否则 `catchUp: "once"` 会把这一格再跑一遍）；
 * - `nextFire` = 下一次触发的**计划槽位**：从槽位推进，不从「跑完时刻」推进（否则周期被执行时长拖慢）。
 *   它是**落盘的**（`scheduler_tasks.next_fire`）：重启只能读它，不能靠「最后一条运行 + 间隔」反推
 *   （手动运行是彩排，`scheduledFor` 是手动时刻，反推会把间隔任务永久推后一格）。
 *
 * 状态机只碰「什么时候、跑到哪、下一轮」；用户可见文案在 `scheduler-notices.ts`，
 * 投递策略在 `scheduler-delivery.ts`，引擎接线在 `scheduler-executor.ts`。
 */
import { armDelay } from "./plugin-schedule.js";
import { createSchedulerRunScope, type SchedulerRunScope } from "./scheduler-run-scope.js";
import { Scope } from "./core/runtime/scope.js";
import {
	computeNextFire,
	DEFAULT_MAX_CONCURRENT_RUNS,
	DEFAULT_MAX_RUN_MS,
	formatBudget,
	nextSlotFrom,
	normalizeSchedulerInput,
	runBudgetMsFor,
	SCHEDULER_HISTORY_MAX,
	SCHEDULER_LOST_RUN_ERROR,
	SCHEDULER_MAX_TASKS,
	SCHEDULER_MISSED_RUN_ERROR,
	SCHEDULER_OVERDUE_GRACE_MS,
	SCHEDULER_STUCK_MS,
	SchedulerValidationError,
	scheduleKey,
	type SchedulerExecutor,
	type SchedulerExecutorResult,
	type SchedulerOccurrence,
	type SchedulerRunRecord,
	type SchedulerTask,
	type SchedulerTaskInput,
	type SchedulerTaskOrigin,
	type SchedulerTaskView,
} from "./scheduler-model.js";
import {
	budgetExceededNotice,
	interruptedRunNotice,
	loadFailedNotice,
	missedOneShotNotice,
	postponedNotice,
	runFailedNotice,
	runSettledNotice,
	triggerFailedNotice,
	type SchedulerNotice,
} from "./scheduler-notices.js";
import {
	editablePatch,
	loadTasks,
	mergeEditedTask,
	sameSessionFile,
	sanitizeHistory,
	saveRunAndClearOccurrence,
	saveTaskDiff,
	type StoredTask,
	validOrigin,
} from "./scheduler-persistence.js";

export type {
	SchedulerCatchUp,
	SchedulerExecutor,
	SchedulerExecutorResult,
	SchedulerKind,
	SchedulerOccurrence,
	SchedulerRunRecord,
	SchedulerTask,
	SchedulerTaskInput,
	SchedulerTaskOrigin,
	SchedulerTaskView,
} from "./scheduler-model.js";
export {
	computeNextFire,
	DEFAULT_MAX_CONCURRENT_RUNS,
	DEFAULT_MAX_RUN_MS,
	describeIntervalMs,
	nextIntervalSlot,
	nextSlotFrom,
	normalizeSchedulerInput,
	runBudgetMsFor,
	SCHEDULER_HISTORY_MAX,
	SCHEDULER_ID_RE,
	SCHEDULER_MAX_INTERVAL_MS,
	SCHEDULER_MAX_TASKS,
	SCHEDULER_MIN_INTERVAL_MS,
	SCHEDULER_OVERDUE_GRACE_MS,
	SCHEDULER_STUCK_MS,
	SchedulerValidationError,
} from "./scheduler-model.js";
export {
	SCHEDULER_DB_FILE,
	SCHEDULER_FILE,
	sameSessionFile,
	schedulerDbFile,
	schedulerFile,
} from "./scheduler-persistence.js";

/** 并发上限打满时重看「到期但起不来」任务的间隔：避免 setTimeout(0) 空转。 */
const CAP_RETRY_MS = 1_000;

/**
 * `flush()` 等在飞执行的默认预算（上限）：引擎认 abort 时会立刻收尾；不认的（外部 CLI 卡在工具里）
 * 不能把停机拖死——用尽预算就继续走写链。
 *
 * 调用方可以传一个绝对截止时刻（停机时就是「强制退出 − 后续收尾余量」）：它比这个上限更硬，
 * 免得 drain 独呑整个停机预算，反而让 `process.exit` 抢在终态落盘之前。
 */
const FLUSH_DRAIN_MS = 5_000;

function randomOccurrenceId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 一条在飞执行（健康快照只需要这三个事实）。 */
export interface SchedulerRunHandle {
	id: string;
	runId?: string;
	startedAt: number;
}

/**
 * 健康快照要的运行时事实。
 *
 * `runs` 是**全部**在飞执行（包括任务已被删掉的孤儿）：槽位占用与 stuck 判定都必须按它算，
 * 不能按任务视图算——否则「删了任务但引擎没停」的那一轮既不进面板、也不进健康快照，
 * 却能永久占着一个并发槽位。
 */
export interface SchedulerRuntimeState {
	runs?: readonly SchedulerRunHandle[];
	/** 任务库读盘失败的原因（不是「没有任务」）。 */
	loadError?: string;
}

/**
 * 调度器的健康快照（`backgroundExecutors` 的 `health` 直接用它）。
 *
 * 能说明「调度器本身坏了」的只有三种：
 * - **读不出任务库**——不是「没有任务」，而是不知道有哪些任务（不能报 ok）；
 * - **到期了、也没在跑**——定时器停摆（或时间跳变）。合法长跑把别的任务挤在并发上限后面也算同一种
 *   「没按时跑」，所以给 `SCHEDULER_OVERDUE_GRACE_MS` 宽限；
 * - **在飞太久没收尾**——预算到点只请求停止，不能证明执行器真停了。按 `startedAt` 判
 *   `SCHEDULER_STUCK_MS`（任务已删的孤儿也算），否则一个卡死的轮次能让调度器永远报 ok。
 * 任务自己失败（目标项目没了 / 引擎不支持）另外计数：那是任务坏了，不是调度坏了。
 */
export function schedulerHealth(
	tasks: readonly SchedulerTaskView[],
	now = Date.now(),
	runtime: SchedulerRuntimeState = {},
): { ok: boolean; detail: string; stats: Record<string, unknown> } {
	const enabled = tasks.filter((t) => t.enabled);
	// 老调用方式（只给视图）仍然能判 stuck：把视图里的 running/runningSince 当作在飞执行。
	const runs: readonly SchedulerRunHandle[] =
		runtime.runs ??
		tasks
			.filter((t) => t.running)
			.map((t) => ({ id: t.id, startedAt: typeof t.runningSince === "number" ? t.runningSince : now }));
	const runningIds = new Set(runs.map((r) => r.id));
	const knownIds = new Set(tasks.map((t) => t.id));
	const overdue = enabled.filter(
		(t) => !runningIds.has(t.id) && t.nextFire !== null && t.nextFire < now - SCHEDULER_OVERDUE_GRACE_MS,
	);
	const stuck = runs.filter((r) => r.startedAt < now - SCHEDULER_STUCK_MS);
	const orphan = runs.filter((r) => !knownIds.has(r.id));
	const failing = enabled.filter((t) => t.lastRun?.ok === false);
	const ids = overdue.slice(0, 5).map((t) => t.id);
	const stuckIds = stuck.slice(0, 5).map((r) => r.id);
	const detail = [
		runtime.loadError ? `task store unreadable: ${runtime.loadError}` : "",
		overdue.length > 0
			? `${overdue.length} task(s) overdue (not running): ${ids.join(", ")}${overdue.length > ids.length ? "…" : ""}`
			: "",
		stuck.length > 0
			? `${stuck.length} run(s) stuck (started > ${Math.round(SCHEDULER_STUCK_MS / 60_000)}min ago): ${stuckIds.join(", ")}${stuck.length > stuckIds.length ? "…" : ""}`
			: "",
	].filter(Boolean);
	return {
		ok: !runtime.loadError && overdue.length === 0 && stuck.length === 0,
		detail:
			detail.length > 0
				? detail.join("; ")
				: `${tasks.length} task(s), ${enabled.length} enabled, ${runs.length} running`,
		stats: {
			tasks: tasks.length,
			enabled: enabled.length,
			running: runs.length,
			overdue: overdue.length,
			stuck: stuck.length,
			orphanRuns: orphan.length,
			lastRunFailed: failing.length,
		},
	};
}

export class SchedulerStore {
	private tasks = new Map<string, StoredTask>();
	private nextFire = new Map<string, number>();
	/**
	 * 在飞的任务 → { runId, startedAt, scope }：既当重入闸，也是「谁能停这一轮」的唯一凭据。
	 *
	 * - `runId`：`stop()` 释放运行位后，上一代晚到的收尾**不能**把新一代的运行位或
	 *   `occurrence` 改掉（那是重启对账唯一的证据）；
	 * - `scope`：**属于任务，不属于这一代调度器**——删任务（`remove()`）必须能当场请求停止，
	 *   否则引擎不认 abort 时这一轮会永久占着并发槽位（且面板/健康快照都看不见它）。
	 */
	private running = new Map<string, { runId: string; startedAt: number; scope: SchedulerRunScope }>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private started = false;
	/** 任务库读盘失败的原因：不是「没有任务」，健康快照与启动告警都要如实报它。 */
	private loadError: string | undefined;
	/** 调度器根 scope：`stop()` 连带中止所有在飞的执行（每个执行是它的子 scope）。 */
	private root: Scope | null = null;
	/** 并发上限打满时的重试时刻：防止「到期但起不来」被 setTimeout(0) 反复空转。 */
	private capRetryAt = 0;
	/** 本轮已经提醒过「顺延」的任务：长跑任务一个周期一条等于告警风暴，一轮只提醒一次。 */
	private readonly postponed = new Set<string>();
	/** 在飞的一次 `fire()`：停机时 `flush()` 要等它们把终态记录排进写链。 */
	private readonly inflight = new Set<Promise<unknown>>();

	/** 变更与落盘的串行链（见 commit）。 */
	private chain: Promise<unknown> = Promise.resolve();

	private readonly maxConcurrentRuns: number;
	private readonly maxRunMs: number;
	private readonly maxTasks: number;

	constructor(
		private readonly dataDir: string,
		private readonly opts: {
			executor?: SchedulerExecutor;
			validateTask?: (task: SchedulerTask) => void;
			onChange?: () => void;
			notify?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			onTaskRemoved?: (taskId: string) => void;
			/** 同一时刻允许并发执行的定时任务上限（默认 3，防止整点并发打爆资源）。 */
			maxConcurrentRuns?: number;
			/** 单次执行硬超时毫秒数（默认 15 分钟；传 0 表示不限制）。 */
			maxRunMs?: number;
			/** 任务总数上限（默认 `SCHEDULER_MAX_TASKS`）：只拦新建，编辑已有任务不受限。 */
			maxTasks?: number;
			/** 仅测试注入：拦截落盘前校验（模拟磁盘故障回滚）。 */
			beforePersist?: () => void;
		} = {},
	) {
		this.maxConcurrentRuns =
			typeof opts.maxConcurrentRuns === "number" &&
			Number.isFinite(opts.maxConcurrentRuns) &&
			opts.maxConcurrentRuns > 0
				? Math.floor(opts.maxConcurrentRuns)
				: DEFAULT_MAX_CONCURRENT_RUNS;
		this.maxRunMs =
			typeof opts.maxRunMs === "number" && Number.isFinite(opts.maxRunMs) && opts.maxRunMs >= 0
				? Math.floor(opts.maxRunMs)
				: DEFAULT_MAX_RUN_MS;
		this.maxTasks =
			typeof opts.maxTasks === "number" && Number.isFinite(opts.maxTasks) && opts.maxTasks > 0
				? Math.floor(opts.maxTasks)
				: SCHEDULER_MAX_TASKS;
	}

	setExecutor(executor: SchedulerExecutor): void {
		this.opts.executor = executor;
	}

	start(): void {
		// 幂等门必须在 `load()` 之前：重复 start（多一个 boot 调用点）不能拿磁盘快照覆盖
		// 一个还在飞的 commit —— 那条变更已经排队写盘，重读只会在写完前把内存回退成旧值。
		if (this.started) return;
		this.load();
		this.started = true;
		this.postponed.clear();
		this.root = new Scope(undefined, "scheduler");
		if (this.loadError) {
			// 读不出来 ≠ 没有任务：如实告知（磁盘上的行不会被删：saveTaskDiff 只删 prev 里有的 id）。
			this.announce(loadFailedNotice(this.loadError));
		}
		this.reconcileInterruptedRuns();
		const now = Date.now();
		let hasDueCatchUp = false;
		for (const task of this.tasks.values()) {
			if (!task.enabled) continue;
			// 相位以**落盘的 `next_fire`** 为准（它才是「上一格之后该跑的那一格」）。
			// 旧库 / 崩溃在写相位之前：磁盘相位不领先于最后一条计划内槽位，此时才按历史反推；
			// 手动运行（`manual`）是彩排，`scheduledFor` 是手动时刻，不参与反推。
			const planned = lastPlannedSlot(task);
			const stored = typeof task.nextFireAt === "number" && Number.isFinite(task.nextFireAt) ? task.nextFireAt : null;
			let next: number | null;
			if (stored !== null && stored > (planned ?? 0)) {
				next = stored;
			} else {
				const fromBase = planned ?? Math.max(0, task.updatedAt);
				next = nextSlotFrom(task, fromBase, fromBase);
			}
			if (next === null) continue;
			if (next <= now && task.oneShot && task.catchUp !== "once") {
				// 一次性只有一个槽位：错过就不再重排（顺延一个 interval = 静默改期）。
				this.markOneShotMissed(task.id, next);
				continue;
			}
			if (next <= now && task.catchUp === "once") {
				this.setPhase(task.id, next);
				hasDueCatchUp = true;
			} else if (next <= now) {
				this.setPhase(task.id, nextSlotFrom(task, next, now));
			} else {
				this.setPhase(task.id, next);
			}
		}
		if (hasDueCatchUp) {
			void this.tick(now).catch((err) => this.reportFailure(err));
		}
		this.scheduleNextTimer();
	}

	/**
	 * 等串行写队列（commit / recordRun）全部落盘，供优雅停机或测试收尾使用。
	 *
	 * **先等在飞执行收尾**：一次运行只有在 `fire()` 的后续里才会把终态记录排进写链，
	 * 所以只 `await this.chain` 会漏掉「停机那一下正在跑的那一轮」——它的终态写会与
	 * `process.exit` 赌命，输掉的结果是下次启动把一次**已知中止**的运行报成「结果未知」。
	 *
	 * `deadlineAtMs` 是**绝对截止时刻**（缺省 = 只受 `FLUSH_DRAIN_MS` 上限约束）：停机时传
	 * 「强制退出 − 其余收尾余量」，保证 drain 不会把整个停机预算吃光、把终态写留给 force exit。
	 */
	async flush(deadlineAtMs?: number): Promise<void> {
		const remainingMs = (): number => {
			if (deadlineAtMs === undefined || !Number.isFinite(deadlineAtMs)) return FLUSH_DRAIN_MS;
			return Math.max(0, Math.floor(deadlineAtMs - Date.now()));
		};
		const drainMs = Math.min(FLUSH_DRAIN_MS, remainingMs());
		if (this.inflight.size > 0 && drainMs > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			// `allSettled` 在调用时就把可迭代对象取完了：这里就是当时的在飞快照。
			await Promise.race([
				Promise.allSettled(this.inflight),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, drainMs);
					timer.unref?.();
				}),
			]);
			if (timer) clearTimeout(timer);
		}
		// 写链可能在上面的等待里又长出新的一段：等到引用稳定为止（有上限，不拿停机赌死锁）。
		for (let i = 0; i < 50; i++) {
			const pending = this.chain;
			await pending.catch(() => {});
			if (this.chain === pending) break;
			if (remainingMs() <= 0) break;
		}
	}

	/** 把一次执行登记进「在飞」，供 `flush()` 收尾等待；返回原 promise。 */
	private track<T>(work: Promise<T>): Promise<T> {
		const settled = work.then(
			() => {},
			() => {},
		);
		this.inflight.add(settled);
		void settled.finally(() => this.inflight.delete(settled));
		return work;
	}

	stop(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.capRetryAt = 0;
		this.postponed.clear();
		// 连带中止在飞的执行：停止不应该留下一个还在写历史的后台轮次。
		// 逐个 scope 先停（root 之前就起跑、没绑到根的那些也要停），再卸根。
		for (const run of this.running.values()) run.scope.dispose("scheduler:stop");
		this.root?.dispose("scheduler:stop");
		this.root = null;
		// 运行位属于「这一代调度器」：`stop()` 已经把它们的 scope 卸了，槽位跟着释放。
		// 旧轮次晚到的收尾靠 `runId` 自验（`finalizeRun` / `recordRun`），不会抹掉新一代的运行身份。
		this.running.clear();
		this.started = false;
	}

	private scheduleNextTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (!this.started) return;
		const now = Date.now();
		let earliest: number | null = null;
		for (const task of this.tasks.values()) {
			if (!task.enabled || this.running.has(task.id)) continue;
			const next = this.phaseOf(task, now);
			if (next === null) continue;
			if (earliest === null || next < earliest) earliest = next;
		}
		if (earliest === null) return;
		// 到期却没起来（并发上限）时不能 setTimeout(0) 空转：退到 1s 后再看，
		// 而任何一次跑完都会重新排定时器，所以不会错过空出槽位的时刻。
		const delay = Math.max(armDelay(earliest, now), this.capRetryAt - now, 1);
		this.timer = setTimeout(() => {
			void this.onTimerFired().catch((err) => this.reportFailure(err));
		}, delay);
		this.timer.unref?.();
	}

	private async onTimerFired(): Promise<void> {
		if (!this.started) return;
		try {
			await this.tick(Date.now());
		} finally {
			this.scheduleNextTimer();
		}
	}

	load(): void {
		const loaded = loadTasks(this.dataDir);
		this.tasks = loaded.tasks;
		this.loadError = loaded.error;
	}

	/**
	 * 相位（`nextFire`）的**唯一写点**：内存投影 + 磁盘镜像。
	 *
	 * 相位属于排期，不属于历史：重启必须能原样接上，不能靠「最后一条运行 + 间隔」反推
	 * （手动运行会把反推结果推后一格）。镜像写是合并的：同一任务连续变更多次只落一次；
	 * 写失败只记账，内存调度继续（与旧行为一致：不把调度拖在磁盘上）。
	 */
	private setPhase(id: string, phase: number | null): void {
		if (phase === null) this.nextFire.delete(id);
		else this.nextFire.set(id, phase);
		this.persistPhase(id);
	}

	private persistPhase(id: string): void {
		const chained = this.commit((tasks) => {
			const row = tasks.get(id);
			if (!row) return false;
			const phase = this.nextFire.get(id) ?? null;
			if ((row.nextFireAt ?? null) === phase) return false;
			const updated: StoredTask = { ...row };
			if (phase === null) delete updated.nextFireAt;
			else updated.nextFireAt = phase;
			tasks.set(id, updated);
			return true;
		});
		chained.catch((err) => this.reportFailure(err));
	}

	/**
	 * 一个任务的**相位**（下一次触发的计划槽位）：内存投影 → 磁盘列 → 按排期形状推一个。
	 *
	 * 相位只有两个来源：`this.nextFire`（本进程的排期投影，`setPhase()` 是唯一写点）与
	 * `StoredTask.nextFireAt`（同一值的磁盘镜像）。**别处不得直接 `this.nextFire.set(...)`**：
	 * 那样写出来的值既没落盘、也不是排期决策的结果，`list()` 却会把它当真相报给面板
	 * （重启后与磁盘不一致 = 面板显示的下次触发时间是假的）。
	 */
	private phaseOf(task: StoredTask, now = Date.now()): number | null {
		const memo = this.nextFire.get(task.id);
		if (typeof memo === "number" && Number.isFinite(memo)) return memo;
		if (typeof task.nextFireAt === "number" && Number.isFinite(task.nextFireAt)) return task.nextFireAt;
		// 没相位（旧库 / 落盘失败的镜像）时只能按排期形状推：只用于「现在该不该跑」，不写回。
		return task.enabled ? computeNextFire(task, Math.max(now, task.updatedAt)) : null;
	}

	/** 健康快照要的运行时事实（引导文件只转交，不自己拼）。 */
	runtimeState(): SchedulerRuntimeState {
		return {
			runs: [...this.running].map(([id, run]) => ({ id, runId: run.runId, startedAt: run.startedAt })),
			...(this.loadError ? { loadError: this.loadError } : {}),
		};
	}

	/**
	 * 读盘失败的持久告警（客户端每次拉列表都该看到）：`null` = 库是好的。
	 *
	 * 启动时那条 notice 是广播的，那时可能还没有客户端；面板的 `schedule_list` 再报一次，
	 * 才不会出现「面板 0 条 + 用户以为任务被删光了」。
	 */
	loadFailure(): SchedulerNotice | null {
		return this.loadError ? loadFailedNotice(this.loadError) : null;
	}

	/**
	 * 真值提交：把这次变更应用到**最新状态**上，串行落盘，写完才切换内存投影。
	 * 落盘失败则不提交（内存保持原样，调用方各自兜底）。
	 *
	 * `apply` 返回 `false` = 没有实际变更（例如相位镜像已经一致）：不落盘、不切换投影。
	 */

	private commit(apply: (tasks: Map<string, StoredTask>) => void | boolean): Promise<void> {
		const run = async () => {
			const prev = this.tasks;
			const next = new Map(prev);
			if (apply(next) === false) return;
			await this.persistDiff(prev, next);
			this.tasks = next;
		};
		const chained = this.chain.then(run, run);
		this.chain = chained.catch(() => {});
		return chained;
	}

	/** 同步读侧（`start()` 的重启对账）触发的落盘：排队提交，不阻塞启动。 */
	private queueSettledRun(id: string, run: SchedulerRunRecord): void {
		const execute = async () => {
			if (!this.tasks.has(id)) return;
			this.persistRunAndClearOccurrence(id, run);
		};
		const chained = this.chain.then(execute, execute);
		this.chain = chained.catch(() => {});
		chained.catch((err) => this.reportFailure(err));
	}

	private async persistDiff(prev: Map<string, StoredTask>, next: Map<string, StoredTask>): Promise<void> {
		this.opts.beforePersist?.();
		saveTaskDiff(this.dataDir, prev, next);
	}

	private persistRunAndClearOccurrence(id: string, run: SchedulerRunRecord): void {
		this.opts.beforePersist?.();
		saveRunAndClearOccurrence(this.dataDir, id, run);
	}

	private reportFailure(err: unknown): void {
		console.error("[scheduler] execution failed:", err);
	}

	/** 一条用户可见回执：句子在 `scheduler-notices.ts`，这里只负责送出去。 */
	private announce(notice: SchedulerNotice): void {
		this.notify(notice.level, notice.zh, notice.en);
	}

	private notify(...args: Parameters<NonNullable<typeof this.opts.notify>>): void {
		try {
			this.opts.notify?.(...args);
		} catch (err) {
			this.reportFailure(err);
		}
	}

	private changed(): void {
		try {
			this.opts.onChange?.();
		} catch {}
	}

	list(): SchedulerTaskView[] {
		const now = Date.now();
		return [...this.tasks.values()]
			.map((t) => {
				const history = sanitizeHistory(t.history);
				return {
					id: t.id,
					target: t.target ?? "conversation",
					...(t.graphId ? { graphId: t.graphId } : {}),
					name: t.name,
					description: t.description,
					cwd: t.cwd,
					kind: t.kind,
					spec: t.spec,
					...(t.timezone ? { timezone: t.timezone } : {}),
					prompt: t.prompt,
					...(t.materials?.length ? { materials: [...t.materials] } : {}),
					enabled: t.enabled,
					model: t.model,
					thinkingLevel: t.thinkingLevel,
					catchUp: t.catchUp,
					conversationId: t.conversationId,
					sessionFile: t.sessionFile ?? "",
					...(t.botId ? { botId: t.botId } : {}),
					oneShot: t.oneShot,
					ownConversation: t.ownConversation,
					newConversationPerRun: t.newConversationPerRun,
					engine: t.engine,
					...(t.origin ? { origin: { ...t.origin } } : {}),
					...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
					createdAt: t.createdAt,
					updatedAt: t.updatedAt,
					nextFire: this.phaseOf(t, now),
					lastRun: history[0] ?? null,
					history,
					running: this.running.has(t.id),
					...(this.running.get(t.id)?.startedAt !== undefined
						? { runningSince: this.running.get(t.id)!.startedAt }
						: {}),
				} satisfies SchedulerTaskView;
			})
			.sort((a, b) => a.name.localeCompare(b.name, "zh"));
	}

	/**
	 * 新建或编辑任务。
	 *
	 * **编辑是 patch**：只把调用方真的给了的字段盖到「链上最新那一行」再归一，
	 * 所以 `{ id, enabled: false }` / `{ id, name }` 这类部分编辑是合法的（`undefined` = 不改，`""` = 清空）。
	 * 归一、校验、合并、相位计算全在**串行链上**做：链外读到的快照可能比运行中的 commit 旧。
	 */
	async upsert(input: SchedulerTaskInput, origin?: SchedulerTaskOrigin): Promise<SchedulerTask> {
		if (origin !== undefined && !validOrigin(origin)) throw new Error("Invalid scheduled-task creation origin");
		let stored!: StoredTask;
		let storedPhase: number | null = null;
		await this.commit((tasks) => {
			const idRaw = String(input.id ?? "").trim();
			const latest = idRaw ? tasks.get(idRaw) : undefined;
			const task = normalizeSchedulerInput(latest ? patchBase(latest, input) : input);
			this.opts.validateTask?.(task);
			const patch = editablePatch(input, task);
			const history = latest?.history ? sanitizeHistory(latest.history) : [];
			// 相位：排期形状没变且本来就有相位 → 留着（改个名字 / 换个模型不该推后一个周期）；
			// 新建、换 cron、停用→启用 → 从「现在」重新起算。
			const keepsSlot =
				latest !== undefined &&
				Boolean(latest.enabled) &&
				this.nextFire.has(task.id) &&
				scheduleKey(latest) === scheduleKey(task);
			const phase = !task.enabled
				? null
				: keepsSlot
					? (this.nextFire.get(task.id) ?? null)
					: computeNextFire(task, Date.now());
			storedPhase = phase;
			if (!latest) {
				// 上限只拦**新建**：编辑已有任务（改名/换引擎）永远可用。抛在 apply 里 = 内存与磁盘都不动。
				if (tasks.size >= this.maxTasks) {
					throw new SchedulerValidationError(
						"too_many_tasks",
						`定时任务数量已达上限（${this.maxTasks} 个）：先删掉不再需要的任务再新建。`,
						`Too many scheduled tasks (limit ${this.maxTasks}): delete unused tasks before creating more.`,
					);
				}
				// 新建时没有地址 = 这条任务还没有自己的对话：第一次运行会建一条并记住。
				const created: StoredTask = withPhase(
					{
						...task,
						history,
						...(origin ? { origin: { ...origin } } : {}),
						...(task.target !== "canvas" && !task.conversationId && !task.sessionFile ? { ownConversation: true } : {}),
					},
					phase,
				);
				tasks.set(task.id, created);
				stored = { ...created };
				return;
			}
			const next = mergeEditedTask(latest, patch, history);
			// 目标换了 = 地址的语义也换了：canvas 任务没有「汇报对话」（留着就是一个用户看不见、
			// 切回来却突然生效的旧绑定）；切回对话时地址已空，按「自有对话」重新开始。
			// 旧实现两件事都不做：切去 canvas 留着旧地址，切回来就静默复用到一个早已不是目标的对话。
			const prevTarget = latest.target ?? "conversation";
			const nextTarget = next.target ?? "conversation";
			if (prevTarget !== nextTarget) {
				if (nextTarget === "canvas") {
					next.conversationId = "";
					next.sessionFile = "";
					next.ownConversation = false;
				} else if (!next.conversationId && !next.sessionFile) {
					next.ownConversation = true;
				}
			}
			// 换了 Bot = 换了它那条私聊：旧地址作废，不能把报告投回上一个 Bot 的对话。
			if (input.botId !== undefined && (latest.botId ?? "") !== (task.botId ?? "")) {
				next.conversationId = "";
				next.sessionFile = "";
				// 同时归为「任务自己的对话」：新 Bot 的地址还不存在，按「有就复用、没有就新建」重建。
				// 少了这一句，任务会掉进「没地址 + 不是自有对话」的死角：无头跑，且**永不改绑**。
				next.ownConversation = task.target !== "canvas";
			}
			const saved = withPhase(next, phase);
			tasks.set(task.id, saved);
			stored = { ...saved };
		});
		// 相位与内存投影对齐：行里已经写了（与这次提交同一事务），这里只切内存 + 做一次同值确认。
		this.setPhase(stored.id, storedPhase);
		this.scheduleNextTimer();
		this.changed();
		return stored;
	}

	async cancelUnstartedFromCalls(
		sessionFile: string,
		toolCallIds: ReadonlySet<string>,
		commit?: () => void,
	): Promise<number> {
		const removed: string[] = [];
		for (const [id, task] of this.tasks) {
			if (
				!task.origin ||
				!sameSessionFile(task.origin.sessionFile, sessionFile) ||
				!toolCallIds.has(task.origin.toolCallId) ||
				this.running.has(id) ||
				task.startedAt !== undefined ||
				task.history?.length
			)
				continue;
			removed.push(id);
		}
		const previous = this.tasks;
		if (removed.length)
			await this.commit((tasks) => {
				for (const id of removed) tasks.delete(id);
			});
		try {
			commit?.();
		} catch (err) {
			if (removed.length) {
				try {
					await this.commit((tasks) => {
						for (const id of removed) {
							const before = previous.get(id);
							if (before) tasks.set(id, before);
						}
					});
				} catch (restoreError) {
					throw new Error(
						`Transcript update failed (${String(err)}); scheduled tasks could not be restored (${String(restoreError)}). Inspect the scheduler before retrying.`,
					);
				}
			}
			throw err;
		}
		if (!removed.length) return 0;
		for (const id of removed) {
			this.nextFire.delete(id);
			try {
				this.opts.onTaskRemoved?.(id);
			} catch (err) {
				this.reportFailure(err);
			}
		}
		this.scheduleNextTimer();
		this.changed();
		return removed.length;
	}

	async remove(id: string): Promise<boolean> {
		const ok = this.tasks.has(id);
		if (!ok) return false;
		await this.commit((tasks) => {
			tasks.delete(id);
		});
		this.nextFire.delete(id);
		this.postponed.delete(id);
		this.scheduleNextTimer();
		this.changed();
		try {
			this.opts.onTaskRemoved?.(id);
		} catch {}
		// 删除 = 这一轮不再有主人：**请求停止**（scope 属于任务，不属于这一代调度器）。
		// 引擎不认 abort 时，健康快照会把它算成 stuck（`runtimeState().runs` 不看任务是否还在）。
		this.running.get(id)?.scope.dispose("scheduler:task-removed");
		return true;
	}

	async setEnabled(id: string, enabled: boolean): Promise<SchedulerTask | null> {
		const prev = this.tasks.get(id);
		if (!prev) return null;
		const t = { ...prev, enabled, updatedAt: Date.now() };
		const phase = enabled ? computeNextFire(t, Date.now()) : null;
		await this.commit((tasks) => {
			tasks.set(id, withPhase(t, phase));
		});
		this.setPhase(id, phase);
		this.scheduleNextTimer();
		this.changed();
		return { ...t };
	}

	/**
	 * 显式改绑（用户命令 / 执行器记地址）。
	 *
	 * `ownConversation` 由调用方决定：执行器按任务类型传；面板「绑定到当前对话」传 `false`
	 * （用户指定的就是用户的对话，失败时绝不自动改绑）。
	 */
	async rebind(
		id: string,
		binding: { conversationId?: string; sessionFile?: string; ownConversation?: boolean },
	): Promise<boolean> {
		const early = this.tasks.get(id);
		if (!early || early.target === "canvas") return false;
		let changed = false;
		// 与 `upsert` 同一条规矩：读-改-写都在串行链上做，不拿外面读到的旧行写回去。
		await this.commit((tasks) => {
			const prev = tasks.get(id);
			if (!prev || prev.target === "canvas") return;
			const t = { ...prev };
			let dirty = false;
			if (binding.conversationId !== undefined) {
				const v = String(binding.conversationId ?? "")
					.trim()
					.slice(0, 128);
				if (v !== t.conversationId) {
					t.conversationId = v;
					dirty = true;
				}
			}
			if (binding.sessionFile !== undefined) {
				const v = String(binding.sessionFile ?? "")
					.trim()
					.slice(0, 1024);
				if (v !== (t.sessionFile ?? "")) {
					t.sessionFile = v;
					dirty = true;
				}
			}
			if (binding.ownConversation !== undefined && binding.ownConversation !== t.ownConversation) {
				t.ownConversation = binding.ownConversation;
				dirty = true;
			}
			if (!dirty) return;
			t.updatedAt = Date.now();
			tasks.set(id, t);
			changed = true;
		});
		if (changed) this.changed();
		return changed;
	}

	async tick(now = Date.now()): Promise<void> {
		const dueTasks: Array<{ task: StoredTask; next: number }> = [];
		for (const task of this.tasks.values()) {
			if (!task.enabled) continue;
			const next = this.phaseOf(task, now);
			if (next === null) continue;
			if (this.running.has(task.id)) {
				// 一次性任务没有「下个周期」可顺延：它只有一个槽位，等它自己收尾（成功即删 / 失败暂停）。
				if (!task.oneShot && next <= now) {
					const nextSlot = nextSlotFrom(task, next, now);
					if (nextSlot !== null) {
						this.setPhase(task.id, nextSlot);
						if (!this.postponed.has(task.id)) {
							this.postponed.add(task.id);
							this.announce(postponedNotice(task, nextSlot));
						}
						this.changed();
					} else {
						this.setPhase(task.id, null);
						this.changed();
					}
				}
				continue;
			}
			if (next <= now) {
				dueTasks.push({ task, next });
			}
		}
		// 按到期时间升序触发，避免并发上限下排在前面的高频任务饿死更早到期的任务。
		dueTasks.sort((a, b) => a.next - b.next);
		for (const { task, next } of dueTasks) {
			if (this.running.size >= this.maxConcurrentRuns) {
				// 起不来的任务仍然是「到期」状态；给它一个退避时刻，不要在每个 tick 里空转重试。
				this.capRetryAt = now + CAP_RETRY_MS;
				break;
			}
			// 传计划槽位而不是 tick 时刻：周期记账与下一次推进都以槽位为准（否则每晚几秒，累积成漂移）。
			void this.track(this.fire(task.id, false, next)).catch((err) => this.reportFailure(err));
		}
	}

	async runNow(id: string): Promise<SchedulerExecutorResult> {
		const task = this.tasks.get(id);
		if (!task) return { ok: false, error: "任务不存在" };
		if (this.running.has(id)) return { ok: false, error: "任务正在执行中" };
		// 并发上限是**资源边界**，不能因为「是用户点的」就绕过：否则连点多个任务就把
		// 「3 个一轮」变成无上限并发（引擎进程 / 模型计费都会被打爆）。
		if (this.running.size >= this.maxConcurrentRuns) {
			return {
				ok: false,
				error: `并发上限已满（最多 ${this.maxConcurrentRuns} 个任务同时执行），请等其中一轮结束再试`,
			};
		}
		return this.track(this.fire(id, true));
	}

	private async fire(id: string, manual: boolean, triggerAt?: number): Promise<SchedulerExecutorResult> {
		const task = this.tasks.get(id);
		if (!task) return { ok: false, error: "任务不存在" };
		const executor = this.opts.executor;
		const startedAt = Date.now();
		// occurrence 与 startedAt 必须同一次 save 落盘：分开写就会出现「记了开始、没记 identity」的窗口。
		const occurrence: SchedulerOccurrence = {
			runId: `run-${randomOccurrenceId()}`,
			scheduledFor: triggerAt !== undefined ? Math.max(0, triggerAt) : startedAt,
			// 彩排标记：崩溃后补记终态时靠它区分「计划内那一格」与「用户点的一下」。
			...(manual ? { manual: true as const } : {}),
		};
		const scheduleBase = triggerAt !== undefined ? Math.max(triggerAt, startedAt) : startedAt;
		// 这一轮开始时的排期形状：跑的过程里被改成另一个 cron / 间隔，就不能再拿旧槽位当锚点。
		const scheduleKeyAtStart = scheduleKey(task);
		// 运行位、scope、下次触发时间必须在第一个 await 之前落到内存：落盘是异步的，否则同一个 tick 里的
		// 第二次触发会穿过重入检查，面板也会在那几毫秒里显示成「没在跑」。落盘失败时逐个回滚，
		// 保持「写失败 = 没开始」这条旧语义。
		const prevNextFire = this.nextFire.get(id) ?? task.nextFireAt ?? null;
		// 运行 scope 与运行位**同一步**建立（都在第一个 await 之前）：两者之间的落盘窗口里
		// 如果发生 `stop()` / 删任务，这一轮就会既占着 running、又没绑到根 scope——永远收不到中止信号，
		// 成为停机后还在跑的僵尸轮次（它的终态写还会排在 flush 之后）。
		const budgetMs = runBudgetMsFor(task, this.maxRunMs);
		const run = createSchedulerRunScope({
			taskId: id,
			maxRunMs: budgetMs,
			...(this.root ? { parent: this.root } : {}),
		});
		this.running.set(id, { runId: occurrence.runId, startedAt, scope: run });
		if (!task.oneShot && !manual) {
			const nextSlot = nextSlotFrom(task, occurrence.scheduledFor, scheduleBase);
			if (nextSlot !== null) this.nextFire.set(id, nextSlot);
			else this.nextFire.delete(id);
		}
		let startRowFound = false;
		let startFailure: unknown;
		try {
			// 相位与运行身份**同一事务**：重启后看到 occurrence 就能确定「这一格已经开始」，
			// 看到 next_fire 就能确定「下一格是哪一格」，不需要从历史反推。
			await this.commit((tasks) => {
				const latest = tasks.get(id);
				// 排队期间任务被删了：**不复活**它（删掉的行不能因为一次触发又冒出来）。
				if (!latest) return false;
				const phase = this.nextFire.get(id) ?? null;
				const row = withPhase(
					{
						...latest,
						occurrence,
						...(task.origin && task.startedAt === undefined ? { startedAt } : {}),
					},
					phase,
				);
				tasks.set(id, row);
				startRowFound = true;
				return true;
			});
		} catch (err) {
			startFailure = err;
		}
		// 只有「提交真的成功」（没有抛错）才算留下了运行记录：apply 里置的标记不能当结论。
		const startPersisted = !startFailure && startRowFound;
		if (!startPersisted) {
			// 没有运行记录（落盘失败 / 任务已删）= 不执行：否则会产生没有任何痕迹的副作用，
			// 重启对账也无从判断结果。回滚「已开始」投影，并如实告警（删除的情况不告警）。
			run.dispose(startFailure ? "scheduler:persist-failed" : "scheduler:task-removed");
			if (this.running.get(id)?.scope === run) this.running.delete(id);
			// 相位**保留已推进的值**（与旧行为一致）：失败一次不该在同一槽位每秒重试一次
			// （那会把「落不了盘」放大成告警风暴）；下一格再试，相位镜像等下一次成功提交对齐。
			// 触发前本来就没有相位（例如暂停中的任务被手动跑）时才清掉。
			if (prevNextFire === null) this.nextFire.delete(id);
			this.scheduleNextTimer();
			if (!startFailure) return { ok: false, error: "任务已被删除，本次未执行" };
			this.reportFailure(startFailure);
			const persistError = `Failed to persist scheduled-task start: ${String(startFailure)}`;
			this.announce(triggerFailedNotice(task, manual, persistError));
			return { ok: false, error: persistError };
		}
		this.changed();
		let result: SchedulerExecutorResult;
		// 预算到点只**请求停止**并告警一次；槽位跟着工作一起结束。
		// 旧实现在预算到点就伪造一个「超时」并释放槽位，而执行器根本不看 signal，同一任务于是可以两轮并飞。
		try {
			if (!executor) {
				result = { ok: false, error: "调度器执行器未接入（当前引擎不支持定时任务）" };
			} else if (run.signal.aborted) {
				// 落盘这一小段时间里调度器已经停了（或任务被删）：不再开新工作，但仍留下一条终态记录。
				result = { ok: false, error: "任务已中止（调度器已停止）" };
			} else {
				result = await run.wait(
					Promise.resolve().then(() => executor({ ...task }, { signal: run.signal })),
					() => this.announce(budgetExceededNotice(task, budgetMs)),
				);
			}
		} catch (err) {
			result = { ok: false, error: String(err instanceof Error ? err.message : err) };
		} finally {
			run.dispose("settled");
		}
		// 预算到点后执行器自己报了失败：把「超时」和它自己的原因一起写进记录，不只留一句「任务已中止」。
		if (run.budgetExceeded && !result.ok) {
			result = {
				...result,
				error: [`执行超时（超过 ${formatBudget(budgetMs, "zh")}，已请求停止）`, result.error ?? ""]
					.filter(Boolean)
					.join("："),
			};
		}
		const durationMs = Date.now() - startedAt;
		let recorded = true;
		try {
			await this.recordRun(
				id,
				{
					at: Date.now(),
					ok: result.ok,
					...(result.accepted ? { accepted: true as const } : {}),
					durationMs,
					target: task.target ?? "conversation",
					...(task.graphId ? { graphId: task.graphId } : {}),
					// 执行器没给 runId 时用触发分配的 identity：历史与账本才对得上同一次运行。
					runId: result.runId ?? occurrence.runId,
					scheduledFor: occurrence.scheduledFor,
					...(result.conversationId ? { conversationId: result.conversationId } : {}),
					...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
					...(result.error ? { error: result.error.slice(0, 500) } : {}),
					...(manual ? { manual } : {}),
				},
				occurrence.runId,
			);
		} catch (err) {
			// 写不进终态记录：保留任务（删了就啥痕迹都没有），并把失败如实交给调用方。
			recorded = false;
			result = {
				ok: false,
				error: `Failed to persist scheduled-task run: ${String(err instanceof Error ? err.message : err)}`,
			};
			this.reportFailure(err);
		}
		await this.finalizeRun({ task, id, manual, occurrence, scheduleKeyAtStart, ok: result.ok, recorded });
		if (result.ok) {
			// 已投递 ≠ 已完成：wake 路径只等「受理」，报告还在那条对话里跑，说「完成」是假话。
			this.announce(runSettledNotice(task, { manual, accepted: result.accepted === true, durationMs }));
		} else {
			this.announce(runFailedNotice(task, { manual, error: result.error }));
		}
		return result;
	}

	/**
	 * 一轮结束后的排期收尾：**决定这一轮之后相位怎么走**（一次性消费 / 从槽位推进 / 排期被改过）。
	 *
	 * 相位的**写**只有 `setPhase()` 一个出口（内存 + 落盘）；这里与 `tick` / `fire` / `upsert` / `setEnabled`
	 * 都只回答「相位该是多少」，不各自去写 `nextFire`/`next_fire`。
	 *
	 * 三种任务的语义在这里分开，不再靠 `finally` 里的 if 组合去猜：
	 * - 一次性：**槽位到点**跑成功 = 这条提醒用掉了（删）；失败 = 留着但**暂停**（用户既看得到失败原因，也能重试。
	 *   旧实现在不论成败都删，一次失败就连任务带历史一起没）；手动「立即运行」是彩排，不消费也不暂停；
	 * - 周期：从这一轮的计划槽位推进（跑得久就跳过错过的槽位，周期不被执行时长拖慢）；
	 * - 手动 / 已暂停 / 排期被改过：各自不推进或重新起算。
	 */
	private async finalizeRun(input: {
		task: StoredTask;
		id: string;
		manual: boolean;
		occurrence: SchedulerOccurrence;
		scheduleKeyAtStart: string;
		ok: boolean;
		recorded: boolean;
	}): Promise<void> {
		const { task, id, manual, occurrence, scheduleKeyAtStart, ok, recorded } = input;
		// 只改**自己那一代**的排期：`stop()` 已清空运行位后重启，上一代晚到的收尾（引擎忽略 abort、
		// 过了很久才 settle）不能再改下一代的下次触发/一次性任务的存亡。
		const ownsSlot = this.running.get(id)?.runId === occurrence.runId;
		this.postponed.delete(id);
		try {
			const cur = this.tasks.get(id);
			if (!ownsSlot) return;
			if (cur && task.oneShot) {
				// **手动运行是彩排**：既不消费这条提醒的槽位，也不因一次试跑失败把它暂停。
				// 旧实现对 manual 一视同仁，于是「点 Run now 试一下」就把待触发的提醒删掉/暂停了。
				if (manual) return;
				this.setPhase(id, null);
				// 写不进终态记录时绝不删任务：删了就再也没有任何痕迹（连失败原因都没了）。
				if (recorded && ok) await this.remove(id);
				else if (cur.enabled) await this.setEnabled(id, false);
			} else if (cur && cur.enabled && !manual) {
				const now = Date.now();
				const currentNext = this.nextFire.get(id) ?? cur.nextFireAt;
				if (scheduleKey(cur) !== scheduleKeyAtStart) {
					// 排期被改过：旧槽位不再属于新规则，从“现在”重新起算一个完整周期。
					this.setPhase(id, computeNextFire(cur, now));
				} else if (currentNext === undefined || currentNext <= now) {
					// 只从「这一轮的计划槽位」推进：跑得久就跳过错过的槽位，但周期不会被执行时长拖慢；
					// 已经排到未来的下次触发（例如运行中顺延）不覆盖。
					this.setPhase(id, nextSlotFrom(cur, occurrence.scheduledFor, now));
				}
			}
		} finally {
			// 槽位只在这里释放：它属于「工作」，不属于「我们等不等它」。
			if (ownsSlot) this.running.delete(id);
			if (this.running.size < this.maxConcurrentRuns) this.capRetryAt = 0;
			this.scheduleNextTimer();
			this.changed();
		}
	}

	/**
	 * 终态记录 + 清 `occurrence`（同一事务）。
	 *
	 * `occurrenceRunId` 是这一轮**触发时**分配的身份：如果任务的 `occurrence` 已经换成新一代，
	 * 这次晚到的终态就得让路（否则会清掉新一代的运行身份，重启对账再也说不清结果未明）。
	 */
	private async recordRun(id: string, run: SchedulerRunRecord, occurrenceRunId = run.runId): Promise<void> {
		if (!this.tasks.has(id)) return;
		// 终态与「清 occurrence」在同一个 SQLite 事务内提交，并与 commit() 串行链保持顺序一致。
		const execute = async () => {
			if (!this.tasks.has(id)) return;
			const current = this.tasks.get(id)?.occurrence;
			if (current && occurrenceRunId && current.runId !== occurrenceRunId) return;
			this.persistRunAndClearOccurrence(id, run);
			const next = new Map(this.tasks);
			const t = next.get(id);
			if (!t) return;
			const { occurrence: _settled, ...rest } = t;
			next.set(id, { ...rest, history: [run, ...sanitizeHistory(t.history)].slice(0, SCHEDULER_HISTORY_MAX) });
			this.tasks = next;
		};
		const chained = this.chain.then(execute, execute);
		this.chain = chained.catch(() => {});
		return chained;
	}

	/**
	 * 一次性任务的槽位在停机期间错过（`catchUp: "skip"`）：**不重排**，留一条「错过」终态并暂停。
	 *
	 * 旧实现对一次性任务也走 `nextSlotFrom()`：把 9 点的提醒改到 10 点（一个用户没选的时刻），
	 * 且再也回不到原意。这里保留证据（面板「上次运行」看得到原因），用户可手动补跑。
	 */
	private markOneShotMissed(id: string, slot: number): void {
		const task = this.tasks.get(id);
		if (!task) return;
		const run = missedRunRecord(task, slot);
		const next = new Map(this.tasks);
		next.set(
			id,
			withPhase(
				{
					...task,
					enabled: false,
					updatedAt: Date.now(),
					history: [run, ...sanitizeHistory(task.history)].slice(0, SCHEDULER_HISTORY_MAX),
				},
				null,
			),
		);
		// `start()` 是同步的：内存先切（后面的 scheduleNextTimer 必须看到「已暂停」），
		// 落盘按执行时的最新行写（不覆盖并发编辑）。
		this.tasks = next;
		this.nextFire.delete(id);
		const chained = this.commit((tasks) => {
			const row = tasks.get(id);
			if (!row) return false;
			tasks.set(id, { ...row });
			return true;
		});
		chained.catch((err) => this.reportFailure(err));
		this.queueSettledRun(id, run);
		this.announce(missedOneShotNotice(task, slot));
		// 面板 / 健康快照读的是内存投影：不通知就会出现「已暂停 + 留了一条错过记录」但界面还显示启用。
		this.changed();
	}

	/**
	 * 重启对账（issues #976）：上一次进程留下了 `occurrence` 却没有终态记录 = 这次触发的结果未知。
	 * 不静默重投（会真的再跑一遍、可能重复推送/重复写数据），只如实告知并提示手动 `runNow`。
	 *
	 * **补一条终态记录，而不是只清身份**：相位是「从上一格计划槽位往后推」，只清 occurrence
	 * 会让这一格看起来「还没跑过」，`catchUp: "once"` 随即就把它再跑一遍——与提示刚说完的
	 * 「不会自动重投」直接矛盾（#1180 回归）。补记后，历史与下一次槽位都从这一格继续；
	 * 落盘失败也不重投（内存已经消费了这一格），下次启动最多再报一次「结果未知」。
	 */
	private reconcileInterruptedRuns(): void {
		const pending = [...this.tasks.values()].filter((task) => task.occurrence);
		if (pending.length === 0) return;
		const next = new Map(this.tasks);
		for (const task of pending) {
			const lost = task.occurrence!;
			this.announce(interruptedRunNotice(task, lost));
			const run = lostRunRecord(task, lost);
			const { occurrence: _lost, ...rest } = task;
			next.set(task.id, {
				...rest,
				history: [run, ...sanitizeHistory(task.history)].slice(0, SCHEDULER_HISTORY_MAX),
			});
			this.queueSettledRun(task.id, run);
		}
		// 内存先切（`start()` 紧随其后就要定相位）：本进程从此把这一格当成已消费。
		this.tasks = next;
		this.changed();
	}
}

/**
 * 中断的一轮补记的终态：`runId` / `scheduledFor` 原样保留。
 *
 * `at` 用计划槽位而不是「补记时刻」：这一轮本来该在那一刻跑。
 */
function lostRunRecord(task: StoredTask, lost: SchedulerOccurrence): SchedulerRunRecord {
	return {
		at: lost.scheduledFor,
		ok: false,
		durationMs: 0,
		runId: lost.runId,
		scheduledFor: lost.scheduledFor,
		...(task.target ? { target: task.target } : {}),
		...(task.graphId ? { graphId: task.graphId } : {}),
		// 手动彩排也要带标记：否则补记的这条会被当成一次计划内运行，重启相位就从手动时刻往后推。
		...(lost.manual ? { manual: true as const } : {}),
		error: SCHEDULER_LOST_RUN_ERROR,
	};
}

/** 一次性任务错过槽位的终态记录：`at` 用原计划时刻，不拿补记时刻冒充。 */
function missedRunRecord(task: StoredTask, slot: number): SchedulerRunRecord {
	return {
		at: slot,
		ok: false,
		durationMs: 0,
		runId: `run-${randomOccurrenceId()}`,
		scheduledFor: slot,
		...(task.target ? { target: task.target } : {}),
		...(task.graphId ? { graphId: task.graphId } : {}),
		error: SCHEDULER_MISSED_RUN_ERROR,
	};
}

/**
 * 最后一条**计划内**运行的槽位（手动运行是彩排，不参与相位反推）。
 *
 * 只在旧库 / 磁盘相位落后时作为回退锚点：新库的相位直接读 `next_fire`。
 */
function lastPlannedSlot(task: StoredTask): number | null {
	for (const run of task.history ?? []) {
		if (run.manual) continue;
		const slot = typeof run.scheduledFor === "number" && Number.isFinite(run.scheduledFor) ? run.scheduledFor : run.at;
		if (typeof slot === "number" && Number.isFinite(slot)) return slot;
	}
	return null;
}

/**
 * 编辑的归一化基底：最新行 + 调用方真的给了的字段（`undefined` = 不改）。
 *
 * `graphId` 单独给也意味着 canvas（`normalizeSchedulerInput` 的推断不能被旧行的 `target` 盖掉）。
 */
function patchBase(latest: StoredTask, input: SchedulerTaskInput): SchedulerTaskInput {
	const base: SchedulerTaskInput = { ...latest };
	for (const [key, value] of Object.entries(input)) {
		if (value !== undefined) (base as Record<string, unknown>)[key] = value;
	}
	if (input.target === undefined && input.graphId !== undefined) delete base.target;
	return base;
}

/** 把相位写进行（`null` = 没有下一次，例如暂停 / 一次性已消费）。 */
function withPhase(row: StoredTask, phase: number | null): StoredTask {
	const next: StoredTask = { ...row };
	if (phase === null) delete next.nextFireAt;
	else next.nextFireAt = phase;
	return next;
}
