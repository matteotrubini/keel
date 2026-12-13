/**
 * 轻量作用域（scope）：**注册即 effect，卸载自动回滚**。
 *
 * 借 `@deepseek-ai/cordis` 的四条语义（见 `docs/architecture-ui.md`「导航 op 的生命周期」），
 * 但不引它的插件加载器与生态——这里只有三样东西：父子树、逆序回滚、有序决策链。
 *
 * 为什么需要它：「新建对话」这条路上的清理（进度条消失、定时器清掉、帧监听解绑）以前散在
 * 4 个地方，靠人记得写；漏一处就留下僵尸进度条或泄漏的 20 秒兜底定时器。把「清理」变成
 * `dispose()` 的**唯一实现**，任何收尾原因（落地 / 服务端终态 / 断连 / 超时 / 换引擎）都只是
 * 不同的 reason，同一个 teardown。
 *
 * 语义对齐 cordis（只搬语义，不搬工程外壳）：
 * - `derive()`        → 子 scope（cordis 里叫 fork；这里改名避开 `child_process.fork` 的单源守卫），
 *                        父 dispose 时连带（幂等、自底向上）
 * - `effect(fn)`      → fn 返回 teardown；本 scope 结束时**逆序**回滚
 * - `on/emit/bail`    → 监听挂在 scope 上，随 scope 解绑；`bail` = 有序决策链，第一个非 null 胜出
 * - `setTimeout`      → 定时器也是 effect，随 scope 自动清
 * - `provide/inject`  → 服务声明式依赖（消费方只认名字，不认实现）
 *
 * 零依赖、DOM/Node 无关（只用 `setTimeout` / `clearTimeout`），前后端同一份。
 */

/** 收尾原因：调用方只传字符串，便于日志与断言（不进协议）。 */
export type DisposeReason = string;

type Listener = (arg: unknown) => unknown;

export class Scope {
	readonly children = new Set<Scope>();
	private readonly effects: Array<() => void> = [];
	private readonly listeners = new Map<string, Listener[]>();
	private readonly services = new Map<string, unknown>();
	private disposedWith: DisposeReason | null = null;

	constructor(
		readonly parent: Scope | undefined = undefined,
		readonly name = "",
	) {
		parent?.children.add(this);
	}

	get disposed(): boolean {
		return this.disposedWith !== null;
	}

	/** 收尾原因（未 dispose 为 null）。诊断与审计读它，不参与调度。 */
	get disposeReason(): DisposeReason | null {
		return this.disposedWith;
	}

	/**
	 * 登记一个副作用：`fn` 现在执行一次，返回的 teardown 在本 scope 结束时逆序执行。
	 * 已经 dispose 的 scope 上登记会**立刻**执行 teardown（幂等：迟到的登记不会泄漏）。
	 */
	effect(fn: () => (() => void) | void): void {
		if (this.disposedWith !== null) {
			runTeardown(fn());
			return;
		}
		const teardown = fn();
		if (typeof teardown === "function") this.effects.push(teardown);
	}

	/** 监听一个事件；随 scope 自动解绑。 */
	on(event: string, fn: Listener): void {
		if (this.disposedWith !== null) return;
		const list = this.listeners.get(event) ?? [];
		list.push(fn);
		this.listeners.set(event, list);
		this.effect(() => () => {
			const current = this.listeners.get(event);
			if (!current) return;
			const next = current.filter((item) => item !== fn);
			if (next.length > 0) this.listeners.set(event, next);
			else this.listeners.delete(event);
		});
	}

	/** 并行派发：所有监听者都跑；抛错不影响其余（错误汇总后交给调用方决定要不要记）。 */
	emit(event: string, arg: unknown): unknown[] {
		const results: unknown[] = [];
		for (const fn of [...(this.listeners.get(event) ?? [])]) {
			try {
				results.push(fn(arg));
			} catch (error) {
				results.push(error);
			}
		}
		return results;
	}

	/**
	 * 有序决策链：按登记顺序问每个监听者，**第一个返回非 null/undefined 的胜出**。
	 * 这就是「完成了吗」这类判断的唯一形状——顺序写在一处，不再是散落各处的 if。
	 */
	bail<T = unknown>(event: string, arg: unknown): T | null {
		for (const fn of [...(this.listeners.get(event) ?? [])]) {
			const result = fn(arg);
			if (result !== undefined && result !== null) return result as T;
		}
		return null;
	}

	/** 定时器也是 effect：scope 结束自动清（超时兜底不会变成泄漏）。 */
	setTimeout(fn: () => void, ms: number): void {
		const id = setTimeout(fn, ms);
		this.effect(() => () => clearTimeout(id));
	}

	setInterval(fn: () => void, ms: number): void {
		const id = setInterval(fn, ms);
		this.effect(() => () => clearInterval(id));
	}

	derive(name = ""): Scope {
		const child = new Scope(this, name);
		if (this.disposedWith !== null) child.dispose(this.disposedWith);
		return child;
	}

	provide<T>(name: string, value: T): void {
		if (this.disposedWith !== null) return;
		this.services.set(name, value);
		this.effect(() => () => this.services.delete(name));
	}

	inject<T>(name: string): T | undefined {
		return this.services.get(name) as T | undefined;
	}

	/**
	 * 结束本 scope：先子后己，先登记后登记逆序回滚，再派发 `dispose`。
	 * **幂等**——第二次调用什么都不做，所以任何收尾路径都可以放心地调它。
	 */
	dispose(reason: DisposeReason): void {
		if (this.disposedWith !== null) return;
		this.disposedWith = reason;
		for (const child of [...this.children]) child.dispose(reason);
		this.children.clear();
		for (const teardown of this.effects.reverse()) runTeardown(teardown);
		this.effects.length = 0;
		const listeners = [...(this.listeners.get("dispose") ?? [])];
		this.listeners.clear();
		for (const fn of listeners) {
			try {
				fn(reason);
			} catch {}
		}
		this.parent?.children.delete(this);
		this.services.clear();
	}
}

function runTeardown(teardown: (() => void) | void): void {
	if (typeof teardown !== "function") return;
	try {
		teardown();
	} catch {}
}
