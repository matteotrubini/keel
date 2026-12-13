/**
 * 后台任务注册表：`bash({ background: true })` 一类长驻命令的**唯一真值源**。
 *
 * 改造自 `pi-background-tasks` v2.6.10（ISC，© 2026 Ismail）的 `src/core/registry.ts`：
 * 只保留 shell 任务的机件（起进程 / 输出落盘 / 硬超时 / 空闲看门狗 / 终态真值 / 停止整棵树 / 持久化），
 * delegate / fusion / attested / 遥测 / EventBus 宿主接口一律不带过来。
 *
 * 与 keel 原 `JobRegistry` 的两处关键差别（也是换芯的收益）：
 *   1. **终态任务留在列表里**（原实现 `finish()` 里直接删记录，所以面板永远只能看到运行中的）；
 *   2. **元数据落盘**（`<dataDir>/bg-tasks/<id>.json`），server 重启后仍能列出「上次跑到哪」，
 *      失联任务按 failed 收场（不复活、不接管 pid）。
 *
 * 红线遵守：
 *   · 子进程只走 `server/spawn-child.ts`（异步 spawn + 一个 `stop()` 收整棵树），禁同步子进程；
 *   · metadata 只走 `versioned-doc`（见 `./durable.ts`）；
 *   · **一个注册表一个 1s ticker**（`setInterval` + `unref`，有运行中的任务才开），超时 / 空闲看门狗 / 进度提醒 /
 *     收尾看门狗全从这里过一遍 —— 不给每个任务各挂一条定时器，也不设远期 `setTimeout`（>6h 分片红线的正解）；
 *   · **终态只报告，不投递**：`onTerminal` 只是挂点，真正喂给会话要走 `TurnRunner`（门 + 回执）+ `session-turns`（唯一出口）。
 */
import type { ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { WriteStream } from "node:fs";
import { sleep } from "../async-utils.js";
import { MAX_BACKGROUND_TIMEOUT_SEC } from "../bash-timeout.js";
import { pidAlive } from "../process-utils.js";
import { spawnChild, type SpawnedChild } from "../spawn-child.js";
import {
	ensureTaskDir,
	listTaskMetadata,
	ORPHAN_OUTPUT_GRACE_MS,
	outputSize,
	readFromOffset,
	readTailText,
	removeTaskFiles,
	sweepOrphanOutputs,
	taskPaths,
	writeTaskMetadata,
} from "./durable.js";
import { bootCommand } from "./shell.js";
import {
	isTerminalStatus,
	type BgTaskReason,
	type BgTaskRegistryOptions,
	type BgTaskSnapshot,
	type BgTaskSpec,
} from "./types.js";

const FIRST_OUTPUT_WAIT_MS = 600;
const TAIL_DEFAULT = 40;
/** 心跳节拍：超时 / 空闲看门狗 / 进度提醒 / 收尾看门狗共用这一次 tick。 */
const TICK_MS = 1000;
/**
 * 进程退出后等 stdio 收尾的上限（与前台执行的「输出收尾 1 秒上限」同口径，见 docs/architecture-terminal.md）。
 *
 * `close` 要等**子进程退出 + 三根 pipe 全关**才来；命令自己后台化时（`cmd &`）孙进程继承了 stdout，
 * 这条 pipe 可能永远不关 —— 拿 `close` 当唯一收场判据就会「进程早没了，任务永远 running」。
 * 所以真值取 `exit`（退出码当场就有），`close` 只用来等输出落盘，超时就不再等。
 */
const EXIT_DRAIN_MS = 1000;
/** `waitMs` 的 `setTimeout` 上限（2^31-1 ms）：超了 Node 会按 1ms 立刻触发，等待窗口当场消失。 */
const MAX_TIMER_MS = 2_147_483_647;
/** 没指定消费者时的增量读游标键（一个任务可以有多个读取方，各持各的游标）。 */
const DEFAULT_READ_CONSUMER = "default";
/** 终态任务默认保留条数：面板能回看，磁盘也不会被日志堆满。 */
const DEFAULT_MAX_RETAINED = 200;
/** 前台等待任务的终态残骸宽限（见 `pruneTerminal`）：够 `promote` 补发通知，又不至于攒成垃圾。 */
const FOREGROUND_GARBAGE_MS = 5 * 60_000;

/** 收场原因：`killed` 只来自用户停止，timeout / idle 算 failed（真值口径与插件一致）。 */
type KillReason = "killed" | "timeout" | "idle";

/** 进度提醒秒数归一（spec 里叫 `progressNotifySec`，快照 / 兼容面叫 `notificationTimeoutSec`）。 */
function progressNotifySecOf(spec: BgTaskSpec): number {
	return Math.max(0, Math.floor(spec.progressNotifySec ?? 0));
}

/**
 * 终态原因的**唯一判定**：先看有没有人下令停（timeout / idle / killed），再看是不是起不来，
 * 最后才是「进程自己退出」。
 *
 * 为什么要有它：`spawn-error` 以前永远产生不了 —— 下游 `reasonOf()` 靠
 * `error.startsWith("timeout after")` 反推，起不来的任务于是被报成「正常退出」（info 级别、
 * 卡片写 "exited with code null"）。reason 是事实，就该在产生它的地方写下来。
 */
function reasonFor(record: TaskRecord): BgTaskReason {
	if (record.killReason === "timeout") return "timeout";
	if (record.killReason === "idle") return "idle";
	if (record.killReason === "killed") return "killed";
	const error = record.snapshot.error;
	if (error?.startsWith("spawn failed") || error?.startsWith("SPAWN_ERROR")) return "spawn-error";
	return "exit";
}

interface TaskRecord {
	snapshot: BgTaskSnapshot;
	child?: ChildProcess;
	stop?: SpawnedChild["stop"];
	stream?: WriteStream;
	timeoutSec: number;
	idleTimeoutSec: number;
	progressNotifySec: number;
	lastOutputAt: number;
	/** 进程真的退出过（`exit` 事件）：退出码 / 信号就是这一刻的真值，`close` 迟到不影响它。 */
	exitedAt?: number;
	exitCode?: number | null;
	exitSignal?: string | null;
	killReason?: KillReason;
	/** metadata 写入链：同一个任务只允许一个写者按序落盘（并发写会互相覆盖成旧状态）。 */
	writeChain?: Promise<void>;
	/** 收场进行中（已写收场行、等日志流 flush）：挡住二次 `finalize`（close 与强制收场会撞车）。 */
	closing?: boolean;
	/** 收场已落盘（`done()` 跑完）：`dispose()` 靠它等最后一笔终态 metadata 写完再退。 */
	finalized?: Promise<void>;
	/** 写进日志的抬头字节数（`awaitFirstOutput` 只回抬头之后的内容）。 */
	headerBytes: number;
	/** 增量读游标：**按消费者分**（模型 A 读过的输出不能被模型 B 的游标吃掉）。 */
	readCursors: Map<string, number>;
	waiters: Array<(snap: BgTaskSnapshot) => void>;
}

export class BgTaskRegistry {
	private readonly tasks = new Map<string, TaskRecord>();
	private seq = 0;
	private disposed = false;
	/** 全注册表共用一条 1s 心跳（有运行中的任务才开，见 `ensureTicker`）。 */
	private ticker: ReturnType<typeof setInterval> | null = null;
	private readonly opts: BgTaskRegistryOptions;
	private readonly now: () => number;

	constructor(opts: BgTaskRegistryOptions) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
		this.reconcile();
	}

	/**
	 * 事后补挂回调（宿主先建单例做重启对账，服务装配时再把 onChange / onTerminal 挂上）。
	 * 只覆盖**传了值**的那几项，不把未传的当成「取消」。
	 */
	setHooks(hooks: Pick<BgTaskRegistryOptions, "onChange" | "onTerminal" | "onProgress">): void {
		if (hooks.onChange) this.opts.onChange = hooks.onChange;
		if (hooks.onTerminal) this.opts.onTerminal = hooks.onTerminal;
		if (hooks.onProgress) this.opts.onProgress = hooks.onProgress;
	}

	/** 运行中的任务数（旧 `JobRegistry.size` 语义）。 */
	get size(): number {
		let n = 0;
		for (const record of this.tasks.values()) {
			if (record.snapshot.status === "running" && !record.snapshot.foreground) n++;
		}
		return n;
	}

	/** 起一个后台任务：立即返回快照，不等命令结束。 */
	start(spec: BgTaskSpec): BgTaskSnapshot {
		if (this.disposed) throw new Error("Background task registry is disposed");
		const command = String(spec.command ?? "").trim();
		if (!command) throw new Error("background task requires a non-empty command");
		const dir = ensureTaskDir(this.opts.dir());
		const id = `${Date.now().toString(36)}${(++this.seq).toString(36).padStart(2, "0")}`;
		const name = (spec.name ?? command).replace(/\s+/g, " ").trim().slice(0, 120) || command.slice(0, 120);
		const { metadataPath, outputPath } = taskPaths(dir, id);
		const startedAt = this.now();
		const timeoutSec = Math.min(Math.max(0, Math.floor(spec.timeoutSec ?? 0)), MAX_BACKGROUND_TIMEOUT_SEC);
		const record: TaskRecord = {
			snapshot: {
				id,
				name,
				command,
				status: "running",
				cwd: spec.cwd,
				outputPath,
				metadataPath,
				startTime: startedAt,
				...(spec.foreground ? { foreground: true } : {}),
				...(spec.origin ? { origin: spec.origin } : {}),
				...(spec.clientId ? { clientId: spec.clientId } : {}),
				notified: false,
				bytesWritten: 0,
				timeoutSec,
				...(progressNotifySecOf(spec) ? { notificationTimeoutSec: progressNotifySecOf(spec) } : {}),
			},
			timeoutSec,
			idleTimeoutSec: Math.max(0, Math.floor(spec.idleTimeoutSec ?? 0)),
			progressNotifySec: Math.max(0, Math.floor(spec.progressNotifySec ?? 0)),
			lastOutputAt: startedAt,
			headerBytes: 0,
			readCursors: new Map(),
			waiters: [],
		};
		this.tasks.set(id, record);
		void this.persist(record);

		const stream = createWriteStream(outputPath, { flags: "a" });
		// WriteStream 的 error（磁盘满 / 权限回收）没有监听会变 uncaughtException：打一行就好，
		// 后续写入由 writeOutput 的守卫拦下。
		stream.on("error", (error) => {
			console.error(`[bg-task] output stream error (${id}): ${error.message}`);
		});
		record.stream = stream;
		const header = `[bg-task] ${new Date(startedAt).toISOString()} cwd=${spec.cwd} timeout=${timeoutSec}s\n$ ${command}\n`;
		stream.write(header);
		record.headerBytes = Buffer.byteLength(header);

		let spawned: SpawnedChild;
		try {
			const target = bootCommand(command);
			spawned = spawnChild({
				cmd: target.file,
				args: target.args,
				cwd: spec.cwd,
				// stdin 接入 pipe，支持交互确认 / send_input；pager 仍由环境变量禁用
				stdio: ["pipe", "pipe", "pipe"],
				env: { PAGER: "cat", GIT_PAGER: "cat", CI: process.env.CI ?? "true" },
			});
		} catch (error) {
			this.finalize(record, "failed", {
				error: `spawn failed: ${(error as Error).message}`,
				reason: "spawn-error",
			});
			return this.copy(record);
		}

		const child = spawned.child;
		child.stdin?.on("error", () => {});
		record.child = child;
		record.stop = spawned.stop;
		record.snapshot.pid = child.pid ?? undefined;
		void this.persist(record);

		const onData = (chunk: Buffer | string) => {
			record.lastOutputAt = this.now();
			this.writeOutput(record, String(chunk));
		};
		// 管道 chunk 的边界是任意的：直接 `String(chunk)` 会把被切断的多字节 UTF-8 解成 U+FFFD。
		// `setEncoding("utf8")` 走 Node 内部的 StringDecoder，残缺序列留到下一块 —— 中文日志、
		// 中文报错是常态，切坏一次就同时污染日志文件、`tail` 给模型的上下文与终态通知卡片。
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", (error) => {
			this.writeOutput(record, `\n[bg-task] SPAWN_ERROR ${error.message}\n`);
			this.finalize(record, "failed", { error: error.message, reason: "spawn-error" });
		});
		// 真值取 `exit`：进程结束这一刻退出码就有了，`close` 只是「输出流也关完了」的通知，可能永远不来。
		child.once("exit", (code, signal) => {
			record.exitedAt = this.now();
			record.exitCode = code ?? null;
			record.exitSignal = signal ?? null;
		});
		child.once("close", (code, signal) => {
			record.exitedAt ??= this.now();
			record.exitCode ??= code ?? null;
			record.exitSignal ??= signal ?? null;
			this.finalize(record, this.statusForClose(record, record.exitCode ?? code), {
				exitCode: record.exitCode ?? code ?? null,
				signal: record.exitSignal ?? signal ?? null,
			});
		});
		this.ensureTicker();
		// 前台等待任务面板看不见（等超时 `promote()` 才入列），推帧只会白刷一次面板。
		if (!spec.foreground) this.opts.onChange?.();
		return this.copy(record);
	}

	/** 只列运行中的（旧 `JobRegistry.list()` 语义，bg_servers 面板行用它）。 */
	list(): BgTaskSnapshot[] {
		return this.sorted().filter((task) => task.status === "running");
	}

	/** 列全部保留的任务（运行中在前，其余按开始时间倒序）。 */
	listAll(): BgTaskSnapshot[] {
		return this.sorted();
	}

	get(id: string): BgTaskSnapshot | undefined {
		const record = this.tasks.get(id);
		return record ? this.copy(record) : undefined;
	}

	/** 非破坏性读尾部（只回尾部，避免上下文被日志淹没）。 */
	tail(id: string, lines = TAIL_DEFAULT): string {
		const record = this.tasks.get(id);
		return record ? readTailText(record.snapshot.outputPath, lines) : "";
	}

	/**
	 * 增量读：默认推进游标，下一次只回新输出。
	 * `consumer` 把游标隔开（对话 id / 面板 / 工具各读各的）：游标挂在任务上的话，两个读取方会互相偷输出。
	 *
	 * 一次只回一窗（`readFromOffset`）：没读完就明说还剩多少字节，游标留在窗口边界。
	 * 静默截断比“多读一窗”坏得多 —— 模型会以为输出到此为止。
	 */
	readNew(id: string, opts: { advance?: boolean; consumer?: string } = {}): string {
		const record = this.tasks.get(id);
		if (!record) return "";
		const key = opts.consumer || DEFAULT_READ_CONSUMER;
		const { text, next, pending } = readFromOffset(record.snapshot.outputPath, record.readCursors.get(key) ?? 0);
		if (opts.advance !== false) record.readCursors.set(key, next);
		const body = text.trimEnd();
		if (pending <= 0) return body;
		return `${body}${body ? "\n" : ""}[bg-task] ${pending} more bytes pending; call bg_task(action="status", incremental=true) again to continue`;
	}

	/**
	 * 起任务后等首屏输出：服务类命令通常几百毫秒内会打印 listening 行。
	 * **只读抬头之后的内容**：抬头（时间/cwd/命令行）是启动时我们自己写的，不该被当成「命令已经输出」。
	 */
	async awaitFirstOutput(id: string, ms = FIRST_OUTPUT_WAIT_MS): Promise<string> {
		const record = this.tasks.get(id);
		if (!record) return "";
		const readBody = (): string => readFromOffset(record.snapshot.outputPath, record.headerBytes).text.trimEnd();
		const deadline = Date.now() + Math.max(0, ms);
		while (Date.now() < deadline) {
			const text = readBody();
			if (text) return text;
			if (isTerminalStatus(record.snapshot.status)) break;
			await sleep(100);
		}
		return readBody();
	}

	/** 等任务在 `waitMs` 内结束；超时仍在跑就返回当前快照与尾部输出（任务继续在后台跑）。 */
	async awaitCompletionOrTimeout(
		id: string,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<{ completed: boolean; snapshot?: BgTaskSnapshot; tail: string }> {
		const record = this.tasks.get(id);
		if (!record) return { completed: true, tail: "" };
		if (isTerminalStatus(record.snapshot.status)) {
			return { completed: true, snapshot: this.copy(record), tail: readTailText(record.snapshot.outputPath, 200) };
		}
		// 兜住超上限的等待值：`setTimeout(>2^31-1)` 会被 Node 夹成 1ms，「先前台等一会儿」当场变成「立刻转后台」。
		const waitMsClamped = Math.min(Math.max(0, waitMs), MAX_TIMER_MS);
		return await new Promise((resolvePromise) => {
			let settled = false;
			// 必须先声明再可能被同步调用：`signal` 进来就已是 aborted 时，`onAbort()` 会在 `setTimeout` 之前跑到这里。
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finishWait = (completed: boolean, snap?: BgTaskSnapshot) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				const idx = record.waiters.indexOf(onExit);
				if (idx >= 0) record.waiters.splice(idx, 1);
				resolvePromise({
					completed,
					snapshot: snap ?? this.copy(record),
					tail: readTailText(record.snapshot.outputPath, completed ? 200 : TAIL_DEFAULT),
				});
			};
			const onExit = (snap: BgTaskSnapshot) => finishWait(true, snap);
			const onAbort = () => {
				this.stop(id);
				finishWait(false);
			};
			record.waiters.push(onExit);
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => finishWait(false), waitMsClamped);
			timer.unref?.();
		});
	}

	/** 向运行中的后台任务标准输入写入数据。 */
	writeInput(id: string, input: string): { ok: boolean; error?: string } {
		const record = this.tasks.get(id);
		if (!record) return { ok: false, error: `Job "${id}" not found` };
		if (record.snapshot.status !== "running") {
			return { ok: false, error: `Job "${id}" is not running (status=${record.snapshot.status})` };
		}
		const stdin = record.child?.stdin;
		if (!stdin || !stdin.writable || stdin.destroyed) {
			return { ok: false, error: `Job "${id}" stdin is not writable` };
		}
		stdin.write(input);
		return { ok: true };
	}

	/** 停止一个运行中的任务（整棵进程树）。返回是否真的发出了停止。 */
	stop(id: string): boolean {
		const record = this.tasks.get(id);
		if (!record || record.snapshot.status !== "running") return false;
		record.killReason ??= "killed";
		const pid = record.snapshot.pid ?? 0;
		if (pid > 1 && record.stop) {
			void record
				.stop()
				.catch(() => {})
				.finally(() => {
					// taskkill 是异步的：close 到了 `finalize` 会自然收场；迟迟不退出就兜底强制收场，
					// 避免面板上「点了停止但一直转」。
					setTimeout(() => {
						const cur = this.tasks.get(id);
						if (!cur || cur.snapshot.status !== "running") return;
						if ((cur.snapshot.pid ?? 0) > 1 && cur.stop) void cur.stop().catch(() => {});
						setTimeout(() => {
							const again = this.tasks.get(id);
							if (again && again.snapshot.status === "running") {
								this.finalize(again, again.killReason === "killed" ? "killed" : "failed", { exitCode: null });
							}
						}, 3000).unref?.();
					}, 4000).unref?.();
				});
		} else {
			this.finalize(record, record.killReason === "killed" ? "killed" : "failed", { exitCode: null });
		}
		return true;
	}

	/**
	 * 删掉一条**终态**记录（连 metadata 与输出一起清）。运行中的不删 —— 那是「停止」的活。
	 * 面板上的「清除」只针对已结束的行：保留是为了回看，清掉是因为不想再看见。
	 */
	forget(id: string): boolean {
		const record = this.tasks.get(id);
		if (!record || !isTerminalStatus(record.snapshot.status)) return false;
		const hidden = record.snapshot.foreground === true;
		this.tasks.delete(id);
		removeTaskFiles(this.opts.dir(), id);
		// 前台等待任务从没进过面板：推帧只会白刷一次。
		if (!hidden) this.opts.onChange?.();
		return true;
	}

	/**
	 * 终态记录按**结束时间**过期（面板「自动清理」里 job 行那一半）：结束早于 `now - olderThanMs` 的
	 * 连 metadata 带输出一起删；运行中的永远不动（那是「停止」的活）。批量删只触发一次 `onChange`。
	 *
	 * `include` 是可见性过滤：共享注册表按 `clientId` 切视图时，一个客户端不该清掉别人的任务。
	 */
	pruneTerminalOlderThan(
		olderThanMs: number,
		opts: { now?: number; include?: (task: BgTaskSnapshot) => boolean } = {},
	): string[] {
		if (!Number.isFinite(olderThanMs) || olderThanMs <= 0) return [];
		const now = opts.now ?? this.now();
		const removed: string[] = [];
		// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: 循环里会删自身
		for (const record of [...this.tasks.values()]) {
			const snapshot = record.snapshot;
			if (!isTerminalStatus(snapshot.status)) continue;
			if (opts.include && !opts.include(snapshot)) continue;
			const endedAt = snapshot.endTime ?? snapshot.startTime;
			if (!Number.isFinite(endedAt) || now - endedAt < olderThanMs) continue;
			this.tasks.delete(snapshot.id);
			removeTaskFiles(this.opts.dir(), snapshot.id);
			removed.push(snapshot.id);
		}
		if (removed.length > 0) this.opts.onChange?.();
		return removed;
	}

	/** 同步语义的停止：发信号后轮询确认进程真没了才返回（面板停止按钮要明确成败）。 */
	async stopAndWait(id: string, timeoutMs = 8000): Promise<{ ok: boolean; exited: boolean; timedOut: boolean }> {
		const record = this.tasks.get(id);
		if (!record) return { ok: false, exited: true, timedOut: false };
		if (record.snapshot.status !== "running") return { ok: false, exited: true, timedOut: false };
		this.stop(id);
		const deadline = Date.now() + Math.max(1000, timeoutMs);
		while (Date.now() < deadline) {
			const cur = this.tasks.get(id);
			if (!cur || cur.snapshot.status !== "running") return { ok: true, exited: true, timedOut: false };
			const pid = cur.snapshot.pid ?? 0;
			if (pid > 1 && !pidAlive(pid)) {
				const grace = Date.now() + 1500;
				while (Date.now() < grace) {
					const again = this.tasks.get(id);
					if (!again || again.snapshot.status !== "running") return { ok: true, exited: true, timedOut: false };
					await sleep(200);
				}
				const still = this.tasks.get(id);
				if (still && still.snapshot.status === "running") {
					this.finalize(still, still.killReason === "killed" ? "killed" : "failed", { exitCode: null });
				}
				return { ok: true, exited: true, timedOut: false };
			}
			await sleep(250);
		}
		return { ok: true, exited: false, timedOut: true };
	}

	/** 停掉所有运行中的任务，返回被停的 id。 */
	stopAll(): string[] {
		const ids = [...this.tasks.values()]
			.filter((record) => record.snapshot.status === "running")
			.map((record) => record.snapshot.id);
		for (const id of ids) this.stop(id);
		return ids;
	}

	/**
	 * 服务器退出前收场：杀整棵进程树，别留孤儿，并把**真终态**写回磁盘。
	 *
	 * 为什么必须 finalize（不只是杀进程）：收场真值只有 `finalize` 一条路。只杀不落盘会在
	 * `<dataDir>/bg-tasks/<id>.json` 里留一条 `status:running` + pid 的假记录，下次启动对账只能
	 * 判成 `failed`（"server restarted before the task finished"）——而事实是「随服务一起停掉的」
	 * （对应用户眼里就是 `killed`）。关服过程中的 `onChange` / `onTerminal` 一律不外发（会话正在拆）。
	 */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.stopTicker();
		const records = [...this.tasks.values()];
		// 先给「随服务一起停」盖章（`stop()` 里就是这一句），再收进程树。顺序不能反：树一收，
		// `close` 就会带着 exit code 先 `finalize` 成 failed/completed —— 那时真值已经被写定了。
		// 已经退出过（`exit` 到了、`close` 还没来）的不盖章：真实退出码才是真值。
		for (const record of records) {
			if (record.snapshot.status !== "running" || record.exitedAt !== undefined) continue;
			record.killReason ??= "killed";
		}
		const stops: Promise<unknown>[] = [];
		for (const record of records) {
			if ((record.snapshot.pid ?? 0) > 1 && record.stop) stops.push(record.stop().catch(() => false));
		}
		await Promise.allSettled(stops);
		for (const record of records) {
			if (record.snapshot.status !== "running") continue;
			// 树没走干净（极端情况）也在这里强制收场：关服不把进程树和「转圈的行」留给下一次启动。
			this.finalize(record, this.statusForClose(record, record.exitCode ?? null), {
				exitCode: record.exitCode ?? null,
				signal: record.exitSignal ?? null,
			});
		}
		// 收场要先 flush 日志流再排 metadata（`finalized` → `writeChain`），否则「终态已写」只是一句口号。
		await Promise.allSettled(records.map((record) => record.finalized ?? Promise.resolve()));
		// 排队中的 metadata 写也要落完：关服不该留下「上一次运行」和磁盘不一致的尾巴。
		await Promise.allSettled(records.map((record) => record.writeChain ?? Promise.resolve()));
	}

	// ── 内部 ────────────────────────────────────────────────────────────────

	/**
	 * 重启对账：metadata 说还在跑，但进程已经不在了（或者压根没被本进程接管）。
	 * **不复活、不接管**（存盘 pid 可能被系统复用，拿它去杀陌生进程比漏报危险得多）：
	 * 一律按 failed 收场，把 pid 留在快照里让人自己判断。
	 */
	private reconcile(): void {
		let tasks: BgTaskSnapshot[];
		try {
			tasks = listTaskMetadata(this.opts.dir());
		} catch {
			return;
		}
		for (const task of tasks) {
			// 前台等待任务落盘只可能是上一进程死在前台调用里：它从没属于过面板，直接丢。
			if (task.foreground === true) {
				removeTaskFiles(this.opts.dir(), task.id);
				continue;
			}
			if (isTerminalStatus(task.status)) {
				this.tasks.set(task.id, this.detachedRecord(task));
				continue;
			}
			const pid = task.pid ?? 0;
			const alive = pid > 1 && pidAlive(pid);
			const recovered: BgTaskSnapshot = {
				...task,
				status: "failed",
				// 真结束时间已不可知：不编一个 `endTime = startTime`（那会让面板显示「跑了 0s」），
				// 时间维度的过期只看 `endTime ?? startTime`，缺字段不影响清理。
				bytesWritten: outputSize(task.outputPath),
				error: alive
					? "server restarted: process is still alive but not owned by this server (not adopted)"
					: "server restarted before the task finished (process not adopted)",
			};
			const record = this.detachedRecord(recovered);
			this.tasks.set(recovered.id, record);
			void this.persist(record);
		}
		// 无主输出（前台任务从不落 metadata）：崩在等待窗口里 / 中止后再也没人 promote，
		// 那份 `<id>.output` 就成了永远没人认领的垃圾（`listTaskMetadata` 只认 `.json`）。
		// 只删超过宽限期的：同目录可能还有另一份注册表正在写（测试并行 / 异常双实例）。
		try {
			sweepOrphanOutputs(this.opts.dir(), { staleBefore: this.now() - ORPHAN_OUTPUT_GRACE_MS });
		} catch {}
		this.pruneTerminal();
	}

	private detachedRecord(snapshot: BgTaskSnapshot): TaskRecord {
		return {
			snapshot,
			timeoutSec: snapshot.timeoutSec,
			idleTimeoutSec: 0,
			progressNotifySec: 0,
			lastOutputAt: snapshot.startTime,
			headerBytes: 0,
			readCursors: new Map(),
			waiters: [],
		};
	}

	/** 有运行中的任务才起 ticker，一条都没有就自己停（不给每个任务各挂一条定时器）。 */
	private ensureTicker(): void {
		if (this.ticker || this.disposed) return;
		this.ticker = setInterval(() => this.tick(), TICK_MS);
		this.ticker.unref?.();
	}

	private stopTicker(): void {
		if (!this.ticker) return;
		clearInterval(this.ticker);
		this.ticker = null;
	}

	private tick(): void {
		let running = false;
		// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: check() 可能同步 finalize 掉自己
		for (const record of [...this.tasks.values()]) {
			if (record.snapshot.status !== "running") continue;
			running = true;
			this.check(record);
		}
		if (!running) this.stopTicker();
	}

	private check(record: TaskRecord): void {
		const snapshot = record.snapshot;
		if (snapshot.status !== "running") return;
		const now = this.now();
		// 收尾看门狗（先于超时判定）：进程已经退出，但 `close` 迟迟不来（孙进程占着 stdout）。
		// 真值早就在 `exit` 里拿到了，这里只等输出落盘一小会儿，超时就按真实退出码收场，不让任务永远挂着。
		// 已下令停止的任务也走这里：`killReason` 只决定终态叫 killed / failed（见 `statusForClose`），
		// 不改变「进程结束了就该收场」——否则`停止`又得等 `stop()` 里那套 4s+3s 兜底。
		if (record.exitedAt !== undefined && now - record.exitedAt >= EXIT_DRAIN_MS) {
			if (record.stream && !record.stream.writableEnded) {
				this.writeOutput(
					record,
					`\n[bg-task] process exited; stopped collecting output after ${EXIT_DRAIN_MS}ms (a child process may still hold the pipe)\n`,
				);
			}
			this.finalize(record, this.statusForClose(record, record.exitCode ?? null), {
				exitCode: record.exitCode ?? null,
				signal: record.exitSignal ?? null,
			});
			return;
		}
		if (record.killReason) return;
		if (record.timeoutSec > 0 && now - snapshot.startTime >= record.timeoutSec * 1000) {
			snapshot.error = `timeout after ${record.timeoutSec}s`;
			record.killReason = "timeout";
			this.stop(snapshot.id);
			return;
		}
		if (record.idleTimeoutSec > 0 && now - record.lastOutputAt >= record.idleTimeoutSec * 1000) {
			snapshot.error = `no output for ${record.idleTimeoutSec}s (idle watchdog)`;
			record.killReason = "idle";
			this.stop(snapshot.id);
			return;
		}
		if (
			record.progressNotifySec > 0 &&
			!snapshot.notified &&
			// 前台等待中的任务没有面板行可以刷，进度提醒只对真后台任务有意义。
			!snapshot.foreground &&
			now - snapshot.startTime >= record.progressNotifySec * 1000
		) {
			snapshot.notified = true;
			void this.persist(record);
			try {
				this.opts.onProgress?.(this.copy(record), readTailText(snapshot.outputPath, 20));
			} catch {}
		}
	}

	private statusForClose(record: TaskRecord, code: number | null): "completed" | "failed" | "killed" {
		if (record.killReason === "timeout" || record.killReason === "idle") return "failed";
		if (record.killReason === "killed") return "killed";
		return code === 0 ? "completed" : "failed";
	}

	private finalize(
		record: TaskRecord,
		status: "completed" | "failed" | "killed",
		extra: { exitCode?: number | null; signal?: string | null; error?: string; reason?: BgTaskReason } = {},
	): void {
		const snapshot = record.snapshot;
		if (isTerminalStatus(snapshot.status) || record.closing) return;
		record.closing = true;
		// 收场完成信号（`done()` 里 release）：先声明再赋值，`done` 可能在同步路径上就跑到。
		let release: (() => void) | undefined;
		record.finalized = new Promise<void>((resolve) => {
			release = resolve;
		});
		// 收场行必须在把状态改成终态**之前**写进日志（`writeOutput` 会拒绝终态后的写入）。
		this.writeOutput(
			record,
			`\n[bg-task] ${status} exit=${extra.exitCode === null ? "null" : (extra.exitCode ?? "?")}\n`,
		);
		// 真值口径：**终态 ⇒ 日志已落盘**。状态在 `end()` 的 flush 回调里才翻，落盘前谁读快照都还是「运行中」，
		// 于是 `bytesWritten` 与尾部输出（通知卡片、面板行）不会再读到 0 或半截——收场行与最后几笔输出还在
		// 写缓冲里时，`statSync` / 读文件只看得到前半截（`bg-tasks-registry` 的单测此前就被这条竞态偶发打红）。
		let settled = false;
		const done = (): void => {
			if (settled) return;
			settled = true;
			snapshot.status = status;
			snapshot.endTime = this.now();
			// 终态原因是**事实字段**：由 `killReason` 与动作本身决定，不留给下游去反解 `error` 文案。
			snapshot.reason = extra.reason ?? reasonFor(record);
			if (extra.exitCode !== undefined) snapshot.exitCode = extra.exitCode;
			if (extra.signal !== undefined && extra.signal !== null) snapshot.signal = extra.signal;
			if (extra.error) snapshot.error = extra.error;
			else if (status === "failed" && !snapshot.error) {
				snapshot.error = `exited with code ${snapshot.exitCode === null ? "null" : (snapshot.exitCode ?? "unknown")}`;
			}
			snapshot.bytesWritten = outputSize(snapshot.outputPath);
			const tail = readTailText(snapshot.outputPath, 20);
			const waiters = record.waiters.splice(0);
			const hadWaiters = waiters.length > 0;
			void this.persist(record);
			this.pruneTerminal();
			for (const wake of waiters) {
				try {
					wake(this.copy(record));
				} catch {}
			}
			// 收场已落到终态、最后一笔 metadata 已排队（`dispose()` 靠这个等落盘）。
			release?.();
			// 关服收场：只把真值写上盘，不再对外回调（会话/通道正在拆，通知没人接）。
			if (this.disposed) return;
			// 前台等待任务面板看不见，也不报终态：结果已经/将要随那次工具调用返回，推帧与通知都是噪声。
			// 真转后台的任务在 `promote()` 里清掉这个标记，此后推帧与终态通知照旧（含「等待期间就已退出」的补发）。
			if (snapshot.foreground === true) return;
			this.opts.onChange?.();
			if (!hadWaiters) {
				try {
					this.opts.onTerminal?.(this.copy(record), tail);
				} catch {}
			}
		};
		if (record.stream && !record.stream.writableEnded) {
			// `close` 是兜底（日志流盘满 / 被回收时 `finish` 不一定来），否则这条会永远卡在「运行中」。
			record.stream.once("close", done);
			record.stream.end(done);
		} else done();
	}

	/**
	 * 把前台等待任务**转成真后台任务**（`runJobWithWait` 等超时了才叫这个）。
	 *
	 * 这是「什么时候才算后台任务」的**唯一判定点**：等待窗口内跑完的命令结果随工具调用返回，
	 * 就不该在面板/磁盘留下一条「已完成」；只有真超过 `waitMs` 还在跑的，此刻才进面板、才报终态。
	 * 与 `promote` 撞上「刚退出但还没等到调用方」的那一瞬也没关系：这里补发一次终态通知。
	 */
	promote(id: string): boolean {
		const record = this.tasks.get(id);
		if (!record || record.snapshot.foreground !== true) return false;
		delete record.snapshot.foreground;
		void this.persist(record);
		this.opts.onChange?.();
		if (isTerminalStatus(record.snapshot.status)) {
			try {
				this.opts.onTerminal?.(this.copy(record), readTailText(record.snapshot.outputPath, 20));
			} catch {}
		}
		return true;
	}

	private writeOutput(record: TaskRecord, text: string): void {
		const stream = record.stream;
		if (!stream || stream.writableEnded || stream.destroyed) return;
		stream.write(text);
	}

	private copy(record: TaskRecord): BgTaskSnapshot {
		return { ...record.snapshot };
	}

	private sorted(): BgTaskSnapshot[] {
		// 前台等待中的任务（`runJobWithWait` 还没超时）不是后台任务：面板/徽标/列表都看不见它。
		const all = [...this.tasks.values()]
			.filter((record) => record.snapshot.foreground !== true)
			.map((record) => this.copy(record));
		all.sort((a, b) => {
			const ar = a.status === "running" ? 0 : 1;
			const br = b.status === "running" ? 0 : 1;
			if (ar !== br) return ar - br;
			return b.startTime - a.startTime || b.id.localeCompare(a.id);
		});
		return all;
	}

	/** 终态保留上限：超出就把最旧的连 metadata 带输出一起删（运行中的永远不动）。 */
	private pruneTerminal(): void {
		const now = this.now();
		// 前台等待任务不该有留存：正常路径由调用方 `forget()` 当场删；这里只兜「调用方被中止/失联」的
		// 残骸（给 `promote` 留一个宽限窗口，否则「超时后瞬间退出」会丢掉那条终态通知）。
		// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: 循环里会删自身
		for (const record of [...this.tasks.values()]) {
			const snap = record.snapshot;
			if (snap.foreground !== true || !isTerminalStatus(snap.status)) continue;
			if (now - (snap.endTime ?? snap.startTime) < FOREGROUND_GARBAGE_MS) continue;
			this.tasks.delete(snap.id);
			removeTaskFiles(this.opts.dir(), snap.id);
		}
		const max = Math.max(1, Math.floor(this.opts.maxRetained ?? DEFAULT_MAX_RETAINED));
		const terminal = [...this.tasks.values()]
			.filter((record) => isTerminalStatus(record.snapshot.status) && record.snapshot.foreground !== true)
			// 按**结束时间**淘汰（不是开始时间）：长跑任务刚结束就被当成「最旧」删掉，用户正要回看它。
			.sort((a, b) => (b.snapshot.endTime ?? b.snapshot.startTime) - (a.snapshot.endTime ?? a.snapshot.startTime));
		for (const record of terminal.slice(max)) {
			this.tasks.delete(record.snapshot.id);
			removeTaskFiles(this.opts.dir(), record.snapshot.id);
		}
	}

	/**
	 * metadata 落盘：**一个任务一条写链**，按发起顺序写。
	 *
	 * 为什么不能直接 `void writeTaskMetadata(...)`：`writeJsonAtomic` 是「临时文件 + rename」，同一文件上的
	 * 并发写完成顺序不保证 —— 起步时的 `running` 可能压在终态后面落盘，重启对账读回来的就是一条永远
	 * running（或没有 pid）的假记录。串行化后最后一笔一定是最新快照，且排队中的写取的是**执行时**的状态
	 * （自然合并掉中间帧，不会把旧状态盖回去）。
	 */
	private persist(record: TaskRecord): Promise<void> {
		// 前台等待任务不落盘：它不进面板、不参与重启对账（重启即丢），写一份永远没人读的 metadata
		// 只会给 `forget` / 清理制造「删了又被迟到的写造回来」的竞态。真转后台时 `promote()` 会补一次。
		if (record.snapshot.foreground === true) return record.writeChain ?? Promise.resolve();
		const next = (record.writeChain ?? Promise.resolve()).then(async () => {
			try {
				await writeTaskMetadata(this.copy(record));
			} catch (error) {
				console.error(`[bg-task] metadata write failed (${record.snapshot.id}): ${(error as Error).message}`);
			}
			// 迟到的写会把已被删掉的记录又造出来（`forget` / 前台残骸清理 / 超配额删除都发生在写进行中）：
			// 记录已不在表里就把文件再收一遍，别让面板/磁盘上多出一条谁也看不见的「已完成」。
			if (this.tasks.get(record.snapshot.id) !== record) removeTaskFiles(this.opts.dir(), record.snapshot.id);
		});
		record.writeChain = next;
		return next;
	}
}
