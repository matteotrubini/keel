/**
 * 共享注册表上的**按客户端视图**。
 *
 * 一个 dataDir 只有一份 `BgTaskRegistry`（真值 + 子进程句柄），客户端隔离靠 `clientId` 字段过滤：
 * 写入口自动盖章，读/停只看得见自己的任务。这样既保住「面板按客户端列任务」的老语义，
 * 又不会出现「两份实例对同一目录互相重启对账、把对方运行中的任务判成 failed」。
 *
 * 方法面对齐 `BackgroundJobsPort`（旧 `JobRegistry` 形状），调用方不需要知道底下是共享的。
 */
import type { BackgroundJobInfo } from "../core/runtime/contracts/background.js";
import type { BgTaskSnapshot, BgTaskSpec } from "./types.js";
import type { BgTaskRegistry } from "./registry.js";
import type { BackgroundJobsPort, JobRegistrySpec } from "./port.js";

/**
 * 注册表快照 → 内核契约的 `BackgroundJobInfo`（**唯一的**边界翻译）。
 *
 * 为什么只留这一层：视图/面板/`bg_task` 全都读 `BgTaskSnapshot` 或 `bgJobRow`，
 * 只有内核契约（`server/core/runtime/contracts/background.ts`，外部引擎与工具面共用）还用
 * `state` / `label` / `since` / `logPath` 这套名字。字段名翻译放在这里一次做完，
 * **不翻译语义**：`status` 直接映射成两态（`running` vs 其余），终态原因照抄 `reason` 事实字段，
 * 不再出现「从 error 文案反推 timeout」那种会在改措辞后静默失效的推断。
 */
export function toJobInfo(task: BgTaskSnapshot): BackgroundJobInfo {
	return {
		id: task.id,
		pid: task.pid ?? 0,
		command: task.command,
		label: task.name,
		cwd: task.cwd,
		...(task.origin ? { origin: task.origin } : {}),
		since: task.startTime,
		logPath: task.outputPath,
		state: task.status === "running" ? "running" : "exited",
		exitCode: task.exitCode ?? null,
		...(task.status === "running" ? {} : { reason: task.reason ?? defaultReason(task) }),
	};
}

/** 早期 metadata 没有 `reason`（老记录）：只按状态给一个，**不猜文案**。 */
function defaultReason(task: BgTaskSnapshot): NonNullable<BackgroundJobInfo["reason"]> {
	if (task.status === "completed") return "exit";
	if (task.status === "killed") return "killed";
	return "exit";
}

export function toJobSpec(spec: JobRegistrySpec, clientId?: string): BgTaskSpec {
	return {
		command: spec.command,
		cwd: spec.cwd,
		...(spec.label ? { name: spec.label } : {}),
		...(spec.timeoutSec ? { timeoutSec: spec.timeoutSec } : {}),
		...(spec.idleTimeoutSec ? { idleTimeoutSec: spec.idleTimeoutSec } : {}),
		...(spec.notificationTimeoutSec ? { progressNotifySec: spec.notificationTimeoutSec } : {}),
		...(spec.origin ? { origin: spec.origin } : {}),
		...(spec.foreground ? { foreground: true } : {}),
		...(clientId ? { clientId } : {}),
	};
}

export class ClientJobs implements BackgroundJobsPort {
	private readonly resolveClientId: () => string | undefined;
	private readonly canonicalize: (id: string) => string;

	/**
	 * `clientId` 可以是函数（过户后要跟着活的那一个走）；`canonicalize` 把**身份归一**，
	 * 用于孤儿运行时过户：老 id 起的任务与新 id 是同一份会话，不能因为换了个 id 就“看不见 / 停不了”。
	 * 映射本身的单源在宿主（`BackgroundTaskService.rebindClient` → `resolveClientId`），这里只问。
	 */
	constructor(
		private readonly registry: BgTaskRegistry,
		clientId?: string | (() => string | undefined),
		canonicalize: (id: string) => string = (id) => id,
	) {
		this.resolveClientId = typeof clientId === "function" ? clientId : () => clientId;
		this.canonicalize = canonicalize;
	}

	/** 这个客户端能不能看见这条任务（没有 clientId 视图 = 全看得见；两边都先归一再比）。 */
	private visible(task: BgTaskSnapshot): boolean {
		const id = this.resolveClientId();
		if (id === undefined) return true;
		if (!task.clientId) return false;
		return this.canonicalize(task.clientId) === this.canonicalize(id);
	}

	private mine(): BgTaskSnapshot[] {
		return this.registry.listAll().filter((task) => this.visible(task));
	}

	start(spec: JobRegistrySpec): BgTaskSnapshot {
		return this.registry.start(toJobSpec(spec, this.resolveClientId()));
	}

	list(): BgTaskSnapshot[] {
		return this.registry.list().filter((task) => this.visible(task));
	}

	listAll(): BgTaskSnapshot[] {
		return this.mine();
	}

	get(id: string): BgTaskSnapshot | undefined {
		const task = this.registry.get(id);
		if (!task || !this.visible(task)) return undefined;
		return task;
	}

	/** 别人的任务：读/停一律当作不存在（不泄露、也不许跨客户端动手）。 */
	private owned(id: string): boolean {
		const task = this.registry.get(id);
		return !!task && this.visible(task);
	}

	tail(id: string, lines?: number): string {
		return this.owned(id) ? this.registry.tail(id, lines) : "";
	}

	readNew(id: string, opts: { advance?: boolean; consumer?: string } = {}): string {
		return this.owned(id) ? this.registry.readNew(id, opts) : "";
	}

	writeInput(id: string, input: string): { ok: boolean; error?: string } {
		return this.owned(id) ? this.registry.writeInput(id, input) : { ok: false, error: `Job "${id}" not found` };
	}

	async awaitFirstOutput(id: string, ms?: number): Promise<string> {
		return this.owned(id) ? await this.registry.awaitFirstOutput(id, ms) : "";
	}

	async awaitCompletionOrTimeout(
		id: string,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<{ completed: boolean; snapshot?: BgTaskSnapshot; tail: string }> {
		if (!this.owned(id)) return { completed: true, tail: "" };
		return await this.registry.awaitCompletionOrTimeout(id, waitMs, signal);
	}

	/**
	 * 前台等待 → 超时才转后台的**唯一实现**（`runJobWithWait` 的语义就这么三条）：
	 *
	 * · 等待窗口内跑完：结果已经随这次调用返回，直接 `forget`（记录 + 日志一起删）——
	 *   它从没属于过「后台任务」，留在面板上就是一条没人认领的「已完成」；
	 * · 窗口到了还在跑：`promote` 成真后台任务（此刻进面板，退出时照旧通知）；
	 * · 调用方中止（ESC / 上层 abort）：进程正在被收，**等它真到终态就把记录删掉**（同样不留行），
	 *   并回报 `aborted: true` —— 工具面不能把「中止」说成「已转后台」（那条任务从不存于面板）。
	 *
	 * 曾经的坑（issue 级现场）：每个 `bash(waitMs=...)` 都把命令登记成任务并永久保留终态，
	 * 于是面板里攒出上百条「已完成 · exit=0」——用户从没起过后台任务。
	 */
	async runJobWithWait(
		spec: JobRegistrySpec,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<{ completed: boolean; job: BgTaskSnapshot; output: string; aborted?: boolean }> {
		const wait = Number.isFinite(waitMs) && waitMs > 0 ? Math.floor(waitMs) : 0;
		if (wait === 0) return { completed: false, job: this.start({ ...spec, foreground: false }), output: "" };
		const job = this.start({ ...spec, foreground: true });
		const res = await this.registry.awaitCompletionOrTimeout(job.id, wait, signal);
		const snapshot = res.snapshot ?? job;
		if (res.completed) {
			this.forget(job.id);
			return { completed: true, job: snapshot, output: res.tail };
		}
		if (signal?.aborted) {
			// `awaitCompletionOrTimeout` 的 onAbort 已经开始收进程；等它到终态再删（`forget` 只收终态）。
			// 等不到（极端情况）也不报错：后面还有 `pruneTerminal` 的前台残骸宽限兜底。
			await this.registry.stopAndWait(job.id, 2000).catch(() => undefined);
			this.forget(job.id);
			return { completed: false, aborted: true, job: snapshot, output: res.tail };
		}
		this.registry.promote(job.id);
		return { completed: false, job: snapshot, output: res.tail };
	}

	kill(id: string): boolean {
		return this.owned(id) ? this.registry.stop(id) : false;
	}

	forget(id: string): boolean {
		return this.owned(id) ? this.registry.forget(id) : false;
	}

	/** 过期删除**本客户端看得见**的终态记录：别人发起的不动（与 `forget()` 同一套隔离口径）。 */
	pruneTerminalOlderThan(olderThanMs: number, opts: { now?: number } = {}): string[] {
		return this.registry.pruneTerminalOlderThan(olderThanMs, {
			...opts,
			include: (task) => this.visible(task),
		});
	}

	async killAndWait(id: string, timeoutMs?: number): Promise<{ ok: boolean; exited: boolean; timedOut: boolean }> {
		if (!this.owned(id)) return { ok: false, exited: true, timedOut: false };
		return await this.registry.stopAndWait(id, timeoutMs);
	}

	killAll(): string[] {
		return this.list()
			.map((job) => job.id)
			.filter((id) => this.registry.stop(id));
	}

	/**
	 * 视图层不持有注册表：dispose 是**空操作**。共享注册表的收场归 `disposeBackgroundTaskHost()`
	 * （server 退出时一次），否则任何一个客户端断开都会把别人的任务连根拔掉。
	 */
	dispose(): void {}
}
