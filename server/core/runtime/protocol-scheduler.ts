/**
 * 定时任务协议类型（WS `schedule_*` / `scheduler_tasks` 的正交面）。
 *
 * 单独一份而不是继续堆在 `protocol.ts`：`protocol.ts` 有行数预算（只许降），而这几张表
 * 与调度域一一对应、没有任何跨域引用 —— 与 `protocol-canvas` / `protocol-background` 同一刀法。
 */
export interface SchedulerRunInfo {
	target?: "conversation" | "canvas";
	graphId?: string;
	runId?: string;
	scheduledFor?: number;
	at: number;
	ok: boolean;
	/**
	 * true = 这一轮只是**把报告投进了对话**，那一轮还在跑（wake 路径只等「受理」）。
	 * `ok` 只回答「这一趟投递/执行有没有出错」，`accepted` 回答「跑完了没有」。
	 */
	accepted?: boolean;
	durationMs: number;
	conversationId?: string;
	/** 本次运行落盘的会话文件：持有方没了（服务重启/对话被回收）也能按文件打开历史 */
	sessionFile?: string;
	error?: string;
	manual?: boolean;
}

export interface SchedulerTaskInput {
	target?: "conversation" | "canvas";
	graphId?: string;
	id?: string;
	name?: string;
	description?: string;
	cwd?: string;
	kind?: "cron" | "interval";
	spec?: string | number;
	timezone?: string;
	prompt?: string;
	/** 任务材料指针（工作区相对路径），每次执行时归一 + 清单化 */
	materials?: string[];
	enabled?: boolean;
	model?: string;
	thinkingLevel?: string;
	catchUp?: "skip" | "once";
	conversationId?: string;
	sessionFile?: string;
	botId?: string;
	oneShot?: boolean;
	ownConversation?: boolean;
	newConversationPerRun?: boolean;
	engine?: string;
}

export interface SchedulerTaskView {
	target?: "conversation" | "canvas";
	graphId?: string;
	id: string;
	name: string;
	description: string;
	cwd: string;
	kind: "cron" | "interval";
	spec: string;
	timezone?: string;
	prompt: string;
	materials?: string[];
	enabled: boolean;
	model: string;
	thinkingLevel: string;
	catchUp: "skip" | "once";
	conversationId: string;
	sessionFile: string;
	botId?: string;
	oneShot: boolean;
	ownConversation?: boolean;
	newConversationPerRun: boolean;
	engine: string;
	createdAt: number;
	updatedAt: number;
	nextFire: number | null;
	lastRun: SchedulerRunInfo | null;
	history: SchedulerRunInfo[];
	running: boolean;
	/** 这一轮开始的时间（`running` 为 true 时才有）：用来看「执行器一直没有收尾」。 */
	runningSince?: number;
}
