import type { DispatchSession } from "./engine-service.js";
import { bgJobRow } from "./core/runtime/bg-job-row.js";
import {
	jobExitNotice,
	jobProgressNotice,
	jobStartNotice,
	type BgJobNotice,
} from "./core/runtime/bg-job-notice.js";
import { ClientJobs, JOB_TASK_PREFIX, backgroundTaskHost, type BgTaskSnapshot } from "./bg-tasks/index.js";
import { buildProjectScriptsFrame, resolveProjectScripts } from "./project-scripts.js";
import type { BgJobRow, ClientMessage, ServerMessage } from "./protocol.js";

/**
 * 后台 job 在面板里的统一形状（插件行由各引擎的插件 sink 补充）。
 *
 * **不要在这里另写字段映射**：投影单源是 `server/core/runtime/bg-job-row.ts`（内核与宿主共用），
 * 这里只是给宿主侧留一个熟悉的旧名字。
 */
export function backgroundJobRow(job: BgTaskSnapshot): BgJobRow {
	return bgJobRow(job);
}

const SCRIPT_NAME_OK = /^[A-Za-z0-9 _.:-]+$/;
const SCRIPT_NAME_MAX = 80;

/**
 * 引擎无关的后台任务宿主服务。
 *
 * `package.json` 脚本、任务注册表、日志、停止/重启都属于这里；引擎只提供当前 cwd/会话 id，
 * 以及把自己的端口行与这里的 job 行合并后投影到面板。切引擎不会换掉任务注册表。
 *
 * **一个 dataDir 一份真值**：注册表走 `backgroundTaskHost(dataDir)` 单例，按客户端只是过滤视图
 * （`ClientJobs`）。旧实现是每客户端一份 `JobRegistry`，两份实例会对同一目录互相重启对账。
 */
/**
 * 面板需要的那一半（job 行 + 批量停 + 过期清理）：`server/background-panel.ts` 只认这三个，
 * 不把整个服务拖进去（模块边界就是这么画的）。
 */
export interface BackgroundPanelTasks {
	rows(clientId: string): BgJobRow[];
	killAllJobs(clientId: string): string[];
	pruneFinishedJobs(clientId: string, thresholdMs: number): string[];
}

/** 没有任务服务时的空面板（独立测试 / 纯端口行场景）：不是第二套实现，只是空行。 */
export const EMPTY_PANEL_TASKS: BackgroundPanelTasks = {
	rows: () => [],
	killAllJobs: () => [],
	pruneFinishedJobs: () => [],
};

export class BackgroundTaskService implements BackgroundPanelTasks {
	private readonly views = new Map<string, ClientJobs>();
	/** 孤儿运行时过户映射：`oldClientId -> newClientId`，避免过户前启动的任务终态找不到会话。 */
	private readonly rebinds = new Map<string, string>();

	constructor(
		private readonly options: {
			dataDir: string;
			getSession(clientId: string): DispatchSession | undefined;
		},
	) {}

	/** 孤儿运行时过户给新 clientId 时迁移视图并记录映射，确保此前在跑的任务终态仍能回调到新会话。 */
	rebindClient(oldId: string, newId: string): void {
		if (!oldId || !newId || oldId === newId) return;
		this.rebinds.set(oldId, newId);
		const oldView = this.views.get(oldId);
		if (oldView) {
			this.views.delete(oldId);
			if (!this.views.has(newId)) this.views.set(newId, oldView);
		}
	}

	private resolveClientId(clientId: string): string {
		let cur = clientId;
		const seen = new Set<string>();
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const next = this.rebinds.get(cur);
			if (!next) break;
			cur = next;
		}
		return cur;
	}

	/**
	 * **一次性视图**（HTTP 路由用）：不进 `views` 表。
	 *
	 * 为什么不能直接用 `registryFor()`：路由里的 `clientId` 来自请求参数，若按它 memoize，
	 * 一个乱传的 id 就能把表撑大（`views` 只增不减）。隔离判据只关心「这次请求是谁」，不需要复用。
	 * 归一仍在：过户前的 `clientId` 跟着 `resolveClientId` 找到活的那一个。
	 */
	transientView(clientId: string): ClientJobs {
		const resolved = this.resolveClientId(clientId);
		return new ClientJobs(backgroundTaskHost(this.options.dataDir), resolved, (id) => this.resolveClientId(id));
	}

	/** 该客户端的任务视图（共享注册表 + `clientId` 过滤）。 */
	registryFor(clientId: string, getClientId?: () => string): ClientJobs {
		const resolved = this.resolveClientId(clientId);
		const existing = this.views.get(resolved);
		if (existing) return existing;
		const registry = backgroundTaskHost(this.options.dataDir, {
			onChange: () => this.refreshAll(),
			// 终态 / 进度只报给发起它的那个客户端（`clientId` 由注册表记在快照上）。
			onTerminal: (task, tail) => {
				if (task.clientId) this.notifyExit(task.clientId, task, tail);
			},
			onProgress: (task, tail) => {
				if (task.clientId) this.notifyProgress(task.clientId, task, tail);
			},
		});
		// 身份两边都归一：任务身上的 `clientId` 可能是过户前的老 id，视图这边是活的那个。
		// 不归一就会「换了 id 之后，过户前起的那批任务在面板上消失、停止也当不存在」——
		// 而 `notifyExit` 一直按 `resolveClientId` 找会话，于是终态照旧能通知，面板却是一片空。
		const view = new ClientJobs(registry, getClientId ?? resolved, (id) => this.resolveClientId(id));
		this.views.set(resolved, view);
		return view;
	}

	/** 注册表变化时刷新所有在线客户端的面板（任务归属由各自的视图隔离）。 */
	private refreshAll(): void {
		for (const clientId of this.views.keys()) this.refresh(clientId);
	}

	/** 该客户端的任务行（运行中 + 保留的终态：面板要能回看“刚才跑完的是什么”）。 */
	rows(clientId: string): BgJobRow[] {
		return this.registryFor(clientId)
			.listAll()
			.map((job) => backgroundJobRow(job));
	}

	killAllJobs(clientId: string): string[] {
		return this.registryFor(clientId).killAll();
	}

	/**
	 * 「自动清理」的 job 行那一半：删掉本客户端看得见、**已结束且结束超阈值**的记录（运行中的不动）。
	 * 端口行由各引擎的 `BgServerTracker.cleanup()` 负责，两者共用同一份阈值（`bgAutoCleanupMin`）。
	 */
	pruneFinishedJobs(clientId: string, thresholdMs: number): string[] {
		const removed = this.registryFor(clientId).pruneTerminalOlderThan(thresholdMs);
		if (removed.length > 0) this.refresh(clientId);
		return removed;
	}

	listProjectScripts(clientId: string, cwd: string | undefined, send: (msg: ServerMessage) => void): void {
		const session = this.options.getSession(clientId);
		const base = (typeof cwd === "string" && cwd.trim()) || session?.cwd || this.options.dataDir;
		try {
			send(buildProjectScriptsFrame(base));
		} catch (error) {
			send({
				type: "project_scripts",
				cwd: base,
				scripts: {},
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	startScript(clientId: string, script: string, cwd?: string): void {
		const name = String(script ?? "").trim();
		if (!SCRIPT_NAME_OK.test(name) || name.length > SCRIPT_NAME_MAX) {
			this.notice(clientId, "warning", `启动脚本名不合法：「${name}」`, `Invalid script name: "${name}"`);
			return;
		}
		const session = this.options.getSession(clientId);
		const dir = (typeof cwd === "string" && cwd.trim()) || session?.cwd || this.options.dataDir;
		const found = resolveProjectScripts(dir);
		if (!found.scripts[name]) {
			this.notice(
				clientId,
				"warning",
				`package.json 里没有脚本「${name}」`,
				`package.json has no script named "${name}"`,
			);
			return;
		}
		try {
			const job = this.registryFor(clientId).start({
				command: `npm run ${name}`,
				cwd: found.cwd,
				label: name,
				origin: session?.activeConversationId?.(),
			});
			// 起的当场就落一条证据：否则「本对话的后台任务」要等下一次状态变化才知道它存在。
			this.noteTranscript(job, jobStartNotice(job));
		} catch (error) {
			this.notice(
				clientId,
				"warning",
				`启动失败：${(error as Error).message}`,
				`Failed to start: ${(error as Error).message}`,
			);
		}
		this.refresh(clientId);
	}

	/**
	 * 重启一条 job = **先停稳，再起同一条**。
	 *
	 * 以前是 `kill()`（fire-and-forget）后立刻 `start()`：端口类服务的新进程会和还没退净的旧进程抢
	 * EADDRINUSE（「点了重启，起来就秒退」）；`timeoutSec` / `notificationTimeoutSec` 也没传回去，
	 * 于是一次重启就把硬超时改成了「不限时」。
	 *
	 * 对外仍是同步 `void`（wire 侧的 `restart_bg_job` 是同步消息，不能改协议）：内部自己等停稳。
	 * `killAndWait` 自带 8s 上限 —— 超时也照旧往下起，不能让用户点了重启却什么也没发生。
	 */
	restartJob(clientId: string, taskId: string): void {
		const id = String(taskId ?? "");
		if (!id.startsWith(JOB_TASK_PREFIX)) return;
		const jobs = this.registryFor(clientId);
		const snapshot = jobs.get(id.slice(JOB_TASK_PREFIX.length));
		if (!snapshot) {
			this.notice(
				clientId,
				"info",
				`后台任务「${id}」不存在或已结束`,
				`Background job "${id}" does not exist or has ended`,
			);
			return;
		}
		void (async () => {
			try {
				if (snapshot.status === "running") await jobs.killAndWait(snapshot.id);
				const restarted = jobs.start({
					command: snapshot.command,
					cwd: snapshot.cwd,
					label: snapshot.name,
					...(snapshot.timeoutSec ? { timeoutSec: snapshot.timeoutSec } : {}),
					...(snapshot.notificationTimeoutSec ? { notificationTimeoutSec: snapshot.notificationTimeoutSec } : {}),
					origin: snapshot.origin ?? this.options.getSession(clientId)?.activeConversationId?.(),
				});
				this.noteTranscript(restarted, jobStartNotice(restarted));
			} catch (error) {
				this.notice(
					clientId,
					"warning",
					`重启失败：${(error as Error).message}`,
					`Failed to restart: ${(error as Error).message}`,
				);
			}
			this.refresh(clientId);
		})();
	}

	/** 清掉一条已结束的任务记录（只对终态生效；运行中的请走 `killJob`）。 */
	forgetJob(clientId: string, taskId: string): void {
		const id = String(taskId ?? "");
		if (!id.startsWith(JOB_TASK_PREFIX)) return;
		const jobs = this.registryFor(clientId);
		if (!jobs.forget(id.slice(JOB_TASK_PREFIX.length))) {
			this.notice(
				clientId,
				"info",
				`后台任务「${id}」还在运行或已不存在`,
				`Background job "${id}" is still running or missing`,
			);
		}
		this.refresh(clientId);
	}

	async killJob(clientId: string, taskId: string): Promise<boolean> {
		const raw = String(taskId ?? "");
		// `job:` 前缀是跨端 token（面板行、`kill_background_server` 消息都带它）。
		// 以前这里直接 `slice(4)`：`"3000"` → `""`、`"abcd1234"` → `"1234"` —— 传错形态会悄悄停到
		// **另一条任务**（或空 id）。其余的 `restartJob` / `forgetJob` 早就 fail-closed，只有漏了这一处。
		if (!raw.startsWith(JOB_TASK_PREFIX)) {
			this.notice(
				clientId,
				"info",
				`后台任务「${raw}」标识无效（缺少 ${JOB_TASK_PREFIX} 前缀）`,
				`Invalid background job id "${raw}" (missing ${JOB_TASK_PREFIX} prefix)`,
			);
			return false;
		}
		const id = raw.slice(JOB_TASK_PREFIX.length);
		const jobs = this.registryFor(clientId);
		const result = await jobs.killAndWait(id);
		if (!result.ok) {
			this.notice(
				clientId,
				"info",
				`后台任务「${taskId}」不存在或已结束`,
				`Background job "${taskId}" does not exist or has ended`,
			);
			await this.noteMissingOrEndedJob(clientId, jobs, id);
		}
		if (result.timedOut) {
			this.notice(
				clientId,
				"warning",
				`后台任务「${taskId}」停止超时，已强制从列表移除；若进程仍在请手动 kill`,
				`Background job "${taskId}" stop timed out, force-removed; kill manually if it is still alive`,
			);
		}
		this.refresh(clientId);
		return result.ok;
	}

	/**
	 * 当用户停止一个已不在运行（不存在或已先一步结束）的任务时，
	 * 往当前对话转录补写一条终态 `background-task-notification`：
	 * 面板的「本对话的后台任务」只从转录派生，不补写的话任务会永远卡在 `running`。
	 */
	private async noteMissingOrEndedJob(clientId: string, jobs: ClientJobs, id: string): Promise<void> {
		const session = this.options.getSession(clientId);
		if (!session?.noteStructured) return;
		const snapshot = jobs.get(id);
		const origin = snapshot?.origin ?? session.activeConversationId?.();
		if (!origin) return;
		const notice: BgJobNotice = {
			...(snapshot
				? jobExitNotice({ ...snapshot, origin }, jobs.tail(id, 40) || undefined)
				: jobExitNotice({
						id,
						command: id,
						origin,
						status: "killed",
						reason: "killed",
						endTime: Date.now(),
						error: "Background job does not exist or has ended",
					})),
			// 仅补写转录让面板不再卡在 running，不唤醒 AI。
			triggerTurn: false,
		};
		try {
			await session.noteStructured(origin, notice);
		} catch {}
	}

	disposeAll(): void {
		// 视图不持有注册表：这里只清视图。注册表的收场归 `disposeBackgroundTaskHost()`（进程退出一次）。
		this.views.clear();
	}

	private refresh(clientId: string): void {
		const targetId = this.resolveClientId(clientId);
		try {
			void this.options
				.getSession(targetId)
				?.listBgServers()
				?.catch(() => {});
		} catch {}
	}

	private notice(clientId: string, level: "info" | "warning" | "error", text: string, textEn: string): void {
		this.options.getSession(this.resolveClientId(clientId))?.emitNotice(level, text, textEn);
	}

	private notifyExit(clientId: string, job: BgTaskSnapshot, tail?: string): void {
		const targetId = this.resolveClientId(clientId);
		const reason = job.reason ?? "exit";
		this.notice(
			targetId,
			reason === "spawn-error" ? "error" : "info",
			`后台任务 ${job.id} 已结束（${reason}，退出码 ${job.exitCode ?? "null"}）：${job.command}`,
			`Background job ${job.id} finished (${reason}, exit=${job.exitCode ?? "null"}): ${job.command}`,
		);
		this.noteTranscript(job, jobExitNotice(job, tail));
	}

	private notifyProgress(clientId: string, job: BgTaskSnapshot, tail?: string): void {
		const targetId = this.resolveClientId(clientId);
		const elapsed = Math.max(1, Math.round((Date.now() - job.startTime) / 1000));
		this.notice(
			targetId,
			"info",
			`后台任务 ${job.id} 已运行 ${elapsed} 秒：${job.command}`,
			`Background job ${job.id} has been running for ${elapsed}s: ${job.command}`,
		);
		this.noteTranscript(job, jobProgressNotice(job, elapsed, tail));
	}

	/**
	 * 把状态通知**也落进转录**（不只是一条飘过的 notice）。
	 *
	 * 面板的「本对话的后台任务」只从转录派生（`collectBgTasks`）：notice 帧它读不出来，
	 * 于是任务永远停在 running。所以终态/进度必须是一条带 `details.job` 的 custom 消息。
	 * 引擎不支持结构化旁述（`noteStructured` 缺省）时只发 notice，不假装成功。
	 */
	private noteTranscript(job: BgTaskSnapshot, notice: BgJobNotice): void {
		const origin = job.origin;
		if (!origin) return;
		const targetId = this.resolveClientId(job.clientId ?? "");
		const session = this.options.getSession(targetId);
		if (!session?.noteStructured) return;
		try {
			void session.noteStructured(origin, notice).catch((err) => {
				console.error("[bg-tasks] noteStructured failed:", err);
			});
		} catch (err) {
			console.error("[bg-tasks] noteStructured threw:", err);
		}
	}
}

/** 这些消息由宿主直接处理，不能进入引擎的可选实现，否则换引擎就会失效。 */
export function handleHostBackgroundTaskMessage(
	msg: ClientMessage,
	clientId: string,
	send: (msg: ServerMessage) => void,
	service: BackgroundTaskService,
): boolean {
	switch (msg.type) {
		case "project_scripts":
			service.listProjectScripts(clientId, msg.cwd, send);
			return true;
		case "start_bg_script":
			service.startScript(clientId, msg.script, msg.cwd);
			return true;
		case "restart_bg_job":
			service.restartJob(clientId, msg.taskId);
			return true;
		case "forget_bg_job":
			service.forgetJob(clientId, msg.taskId);
			return true;
		case "kill_background_server":
			if (msg.taskId?.startsWith(JOB_TASK_PREFIX)) {
				void service.killJob(clientId, msg.taskId);
				return true;
			}
			return false;
		default:
			return false;
	}
}
