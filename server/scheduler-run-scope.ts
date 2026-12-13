/**
 * 一次定时任务执行的 scope（Cordis 语义：**注册即 effect，卸载自动回滚**）。
 *
 * 一次执行要收尾的东西只有三样：中止信号、预算定时器、父 scope 里的登记。收尾只有 `dispose()` 一个出口：
 *
 * - `settled` → 执行真的结束了（正常收尾）
 * - `stop`    → 停机 / 任务被删（abort，等执行自己停）
 *
 * **预算不是结束条件**（这是本模块唯一的口径）：`maxRunMs` 到点只做两件事——`abort()`（请求引擎停下）
 * 与一次告警；`wait()` 仍然等执行器自己 settle。
 *
 * 旧实现在预算到点就伪造一个「超时结果」并释放槽位，而执行器根本不看 `signal`（引擎那一侧没人转发），
 * 于是同一任务可以有两轮同实在飞：一边继续跑、一边被记成失败，下一轮还照样开。槽位属于「工作」，
 * 不属于「我们的等待」，所以只能跟着工作一起结束。
 *
 * 父 scope 是调度器自己的根：`SchedulerStore.stop()` 会连带中止所有在飞的执行。
 *
 * 但**根不是唯一的中止来源**：scope 属于「这一轮」而不属于「这一代调度器」，`SchedulerStore.running`
 * 存的就是它，所以删任务（`remove()`）能单独 dispose 这一轮。没有这一条，引擎不认 abort 时删掉的
 * 任务会留一个永久占着并发槽位的僵尸轮次（面板与健康快照都看不见它）。
 */
import { Scope } from "./core/runtime/scope.js";

export interface SchedulerRunScope {
	/** 执行器拿到的中止信号（预算到点、停机、任务被删都会触发）。 */
	readonly signal: AbortSignal;
	/** 执行期间是否已经花光预算（终态文案据此如实说「超时」）。 */
	readonly budgetExceeded: boolean;
	/** 等执行结束。预算到点只 abort + 回调一次，结果仍由执行器自己给。 */
	wait<T>(work: Promise<T>, onBudget: () => void): Promise<T>;
	/** 唯一收尾出口（幂等）。 */
	dispose(reason: string): void;
}

export function createSchedulerRunScope(input: {
	taskId: string;
	/** 等待预算毫秒数；0 = 不设预算（画布这类自带 deadline 的执行）。 */
	maxRunMs: number;
	/** 调度器根 scope（`stop()` 时连同中止）；缺省 = 独立 scope（单测直接 tick 的场景）。 */
	parent?: Scope;
}): SchedulerRunScope {
	const scope = input.parent
		? input.parent.derive(`scheduler:run:${input.taskId}`)
		: new Scope(undefined, `scheduler:run:${input.taskId}`);
	const ac = new AbortController();
	scope.effect(() => () => ac.abort());
	let budgetHit = false;
	let budgetTimer: ReturnType<typeof setTimeout> | null = null;

	const clearBudget = (): void => {
		if (!budgetTimer) return;
		clearTimeout(budgetTimer);
		budgetTimer = null;
	};

	return {
		signal: ac.signal,
		get budgetExceeded(): boolean {
			return budgetHit;
		},
		async wait<T>(work: Promise<T>, onBudget: () => void): Promise<T> {
			if (input.maxRunMs > 0 && !budgetHit) {
				budgetTimer = setTimeout(() => {
					budgetTimer = null;
					budgetHit = true;
					// 先请求停止再告警：文案说的是「已经在停」，不是「我们不要了」。
					ac.abort();
					onBudget();
				}, input.maxRunMs);
				// 与旧实现一致：预算定时器不吊住进程退出。
				budgetTimer.unref?.();
				scope.effect(() => clearBudget);
			}
			try {
				return await work;
			} finally {
				clearBudget();
			}
		},
		dispose: (reason) => scope.dispose(reason),
	};
}
