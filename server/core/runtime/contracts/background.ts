/**
 * 后台任务面（宿主能力）。
 *
 * 面板上「后台任务」里其实是三类行：端口行（`BgServerTracker` 靠端口 diff 认出来的 AI 起服务）、
 * bash background 的 job 行（后台任务注册表显式登记，不监听端口也能看见）、插件常驻任务行（`pluginTasks`）。
 * 实现就是宿主现成的 `server/bg-servers.ts`（`BgServerTracker`）+ `server/bg-tasks/`（`BgTaskRegistry`），
 * 两者已经由 `AgentService` 装配成一份能出帧的状态（`this.bg` / `this.jobs` / `pluginStopBgTask`）。
 * 宿主侧适配器：`server/core-background-adapter.ts`（接线时新增）。
 *
 * 内核在这里**没有**任何编排可做：进程树 kill、硬超时、日志落盘、端口 diff / 复核、
 * `job:` 前缀解析、清理阈值（设置项 + 兜底分钟数）全归宿主。内核不 spawn、不 kill、不重写。
 *
 * 出帧口径（7 支一致）：**帧与 notice 全由宿主发** —— `bg_servers` 帧由 `push()` 出、每条 notice 都
 * 绑着宿主才知道的原因（端口不在列表 / pid 已换 / 停不掉 / 脚本名不合法 / 清理失败…）、
 * 快照也由宿主自己 flush。内核不补帧、不改文案：在内核里重写一遍就是第二套语义。
 *
 * 失败口径：**端口 reject 就原样冒泡**，内核不 catch、不返回「假装成功」。
 *
 * `abortBash` **不在**这个端口上：老实现靠 `ClientSession.bashKills` 按对话登记 `AbortController`，
 * 而新树的 bash 走 SDK `createBashToolDefinition`（`adapters/tools/guarded.ts`）——句柄就在内核手里，
 * 所以那张表（`BashAbortRegistry`）与「中止 + 出回执」的编排也归内核，宿主没有任何可做的事。
 */
export interface BackgroundJobInfo {
	id: string;
	pid: number;
	command: string;
	label: string;
	cwd: string;
	origin?: string;
	since: number;
	logPath: string;
	state: "running" | "exited";
	exitCode: number | null;
	reason?: string;
	head?: string;
}

export interface BackgroundJobStartSpec {
	command: string;
	cwd: string;
	label?: string;
	timeoutSec?: number;
	notificationTimeoutSec?: number;
	origin?: string;
}

export interface BackgroundJobWaitResult {
	completed: boolean;
	job: BackgroundJobInfo;
	output: string;
	/**
	 * 调用方中止（`signal`）：进程已被收掉，**不是**转后台 —— `job` 不会进面板、也不会有终态通知。
	 * 缺这个字段就只能用 `completed === false` 当作「已转后台」，ESC 之后工具会报告一条并不存在的后台任务。
	 */
	aborted?: boolean;
}

/**
 * `bg_task` 工具面：只碰「宿主的 job」的四个成员。
 *
 * 为什么单独抽：外部引擎（universal）没有宿主的端口面板 / 脚本启动 / 重启编排 —— 它的 bash 是引擎自己的，
 * 但 `bg_task` 仍必须能列出 / 读 / 写 / 停宿主的 job。以前这里被硬当成 `BackgroundPort` 传
 * （`as unknown as BackgroundPort`），于是「假装实现了全部成员」：`killJob` 用
 * `Boolean(promise)` 恒报成功、`listJobs` 用面板行（含端口行）冒充任务列表。
 *
 * 实现单源：`server/bg-tasks/tool-face.ts`（前缀剥离 + 四个方法的唯一翻译）。
 */
export interface BackgroundToolPort {
	/** 列出运行中的后台任务。 */
	listJobs?(): BackgroundJobInfo[];

	/** 查询单个后台任务状态与日志尾部（或自上次读取以来的增量输出）。 */
	getJobStatus?(
		id: string,
		tailLines?: number,
		/** `consumer` 是增量读的游标归属（不传 = 共用默认游标）：两个对话轮询同一个任务时各读各的。 */
		opts?: { incremental?: boolean; consumer?: string },
	): { ok: boolean; job?: BackgroundJobInfo; tail?: string; incremental?: boolean; error?: string };

	/** 向运行中的后台任务写入标准输入。 */
	sendJobInput?(id: string, input: string): { ok: boolean; error?: string };

	/** 终止后台任务并等待退出。 */
	killJob?(id: string): Promise<{ ok: boolean; timedOut?: boolean }>;
}

export interface BackgroundPort extends BackgroundToolPort {
	/**
	 * 插件常驻任务变了：只重投影一帧 `bg_servers`（面板行都在内存里）。
	 * 出帧：宿主（`bg_servers`）。失败：不抛。
	 */
	refreshBgTasks(): void;

	/**
	 * 重投影一帧 `bg_servers`（与 `refreshBgTasks()` 同一件事；保留这个名字是因为它是
	 * wire / `DispatchSession` 的既有成员）。**不再扫监听端口**：端口行已删除，
	 * AI 起的后台任务只有一个真源 —— `server/bg-tasks/` 注册表。
	 * 出帧：宿主（`bg_servers`）。失败：不 reject。
	 */
	listBgServers(): Promise<void>;

	/**
	 * 停一个后台行，两条分支都在宿主里：
	 * `taskId` 带 `job:` 前缀 → `jobs.killAndWait` + 「不存在/超时」notice + 2s 后补一帧；
	 * 其它 `taskId` → 插件常驻任务的 stop 回调。
	 * 返回值 = 真的停了（`false` 时宿主已经发过解释性 notice，调用方不看这个值）。
	 * 出帧：宿主（notice / `bg_servers` / 快照）。失败：查不到或停不掉都**不 reject**，走 `false` + notice。
	 */
	killBackgroundServer(taskId?: string): Promise<boolean>;

	/**
	 * 「全部关闭」：停所有 job 行（插件常驻任务不在内）。返回被停的标识 `job:<id>`。
	 * 出帧：宿主（`bg_servers`）。失败：不 reject。
	 */
	killAllBackgroundServers(): Promise<string[]>;

	/**
	 * 跑一个 `package.json` 脚本（老实现 = 校验脚本名 → `resolveProjectScripts` → `jobs.start`）。
	 * `cwd` 缺省时宿主自己退到「当前对话的 cwd → 进程 cwd」。脚本名不合法 / 没有这个脚本 / 起不来
	 * 都是 warning notice，因此**同步返回 void、不抛**。
	 * 出帧：宿主（notice / `bg_servers` / 快照）。
	 */
	startBgScript(script: string, cwd?: string): void;

	/**
	 * 重启一个 `job:` 行：取 snapshot → `jobs.kill` → 用同样的 command/cwd/label 重起。
	 * 不存在或已结束是 info notice，起不来是 warning notice。同步返回 void、不抛。
	 * 出帧：宿主（notice / `bg_servers` / 快照）。
	 */
	restartBgJob(taskId: string): void;

	/**
	 * 清理已结束的 job 记录（结束时间超阈值），返回被删的标识 `job:<id>`（运行中的不动）。
	 * 阈值解析归宿主：`minutesOverride` > 设置项 `bgAutoCleanupMin` > 兜底分钟数。
	 * 手动清理才发「没有可清理的」notice。
	 * 出帧：宿主（notice / `bg_servers` / 快照）。失败：不 reject。
	 */
	cleanBackgroundLeftovers(minutesOverride?: number): Promise<string[]>;

	/** 启动一个后台任务并等待首屏输出。 */
	startJob?(spec: BackgroundJobStartSpec): Promise<BackgroundJobInfo>;

	/**
	 * 先前台等待 `waitMs`，若未结束则无缝转为后台任务返回。
	 *
	 * 窗口内跑完的那次**不算后台任务**：结果随本次调用返回，宿主不得在面板/磁盘留下一条「已完成」
	 * （只有真超时转后台才入列并参与通知）；调用方中止（`signal`）同理：进程收掉、记录不留，
	 * 回执里 `aborted: true` 与「转后台」区分开。
	 */
	runJobWithWait?(
		spec: BackgroundJobStartSpec & { waitMs: number; signal?: AbortSignal },
	): Promise<BackgroundJobWaitResult>;
}

/**
 * 一次 bash 执行在中止表里的句柄。
 *
 * `signal` 由工具层合成进 SDK 的 `execute`（`AbortSignal.any([上游 signal, 这条])`）：
 * SDK 的 bash 在 signal abort 时会 `killProcessTree`，所以「登记 → abort」就等于真杀掉整棵进程树。
 */
export interface BashAbortHandle {
	readonly signal: AbortSignal;
	/** 执行结束必须调用一次（漏调 = 表里留一条死句柄，`abortBash` 会误报「还有命令在跑」）。 */
	release(): void;
}

/**
 * 对话级 bash 中止表（内核实现：`domains/background/bash-kills.ts`）。
 *
 * 工具侧只认这两个成员：执行开始时 `register`、结束时 `release()`；表本身按对话分桶，
 * 多对话并发时互不误杀。没有对话身份（`conversationId` 为空）就返回 `undefined` —— 不登记，不猜主人。
 */
export interface BashAbortRegistry {
	register(conversationId: string | undefined): BashAbortHandle | undefined;
}
