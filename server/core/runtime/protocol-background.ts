/**
 * 后台任务行的**协议形状**（`bg_servers` 帧 / `bg_task` 回执 / `bash({background})` 回执 / 面板）。
 *
 * 为什么单独一个文件：`protocol.ts` 有体积预算（`tests/unit/core-boundaries.test.ts` 只许降），
 * 而这一族形状是**自成一体**的（行有三支判别：port / plugin / job）。`protocol.ts` 只把它转出去，
 * 消费方照旧 `from "./protocol.js"` 引，不需要知道拆过。
 *
 * 唯一投影器是 `server/core/runtime/bg-job-row.ts` 的 `bgJobRow()`：注册表快照 → `BgJobRow`。
 * 前端唯一归一是 `web/src/bg-task-notification.ts` 的 `bgTaskFromJobRow()`：`BgJobRow` → 聊天条目。
 */
export type BgJobStatus = "running" | "completed" | "failed" | "killed";

/**
 * 面板行 taskId 前缀（`job:<id>`）：行的生成与「停止/重启/清除」的解析必须同源。
 * 住在协议里是因为这是**跨端 token**：服务端拼出来，客户端原样回传。
 */
export const JOB_TASK_PREFIX = "job:";

/**
 * 后台任务状态通知的 `customType`：任务状态变化时服务端往转录里落一条 `custom_message`，
 * 正文给人/模型看，`details.job` 是同一时刻的 `BgJobRow`（与工具回执**同形**）。
 *
 * 为什么必须是结构化条目：任务面板的「本对话的后台任务」只从转录派生（`collectBgTasks`），
 * 纯文本说明它读不出来 —— 那样任务停在 running，面板永远不收敛。
 */
export const BG_TASK_NOTIFICATION_TYPE = "background-task-notification";

export interface BgServer {
	pid?: number;
	taskId?: string;
	plugin?: string;
	since: number;
	name?: string;
	command?: string;
	/**
	 * plugin 行：插件自报的自由文本状态（原样显示）。
	 * job 行：只放 `BgJobStatus` 那四个词（见 `BgJobRow`），别再塞别的字符串。
	 */
	status?: string;
	/** 行来源：plugin（插件常驻任务）/ job（bash background 的后台任务）。 */
	kind?: "plugin" | "job";
	/** job 行：发起归属（对话 id），多对话并行时用来区分是谁起的 */
	origin?: string;
	/** job 行：日志文件路径（面板上可直接复制去 read） */
	logPath?: string;
	/** job 行：结束时间（只有终态有；面板据此分「运行中 / 已结束」） */
	endedAt?: number;
	/** job 行：退出码（只有终态有） */
	exitCode?: number | null;
	/** job 行：失败原因（起不来 / 超时 / 看门狗 / 退出码非零） */
	error?: string;
}

/**
 * job 行的**规范形状**：`kind:"job"` 的那一支。`status` 一定是 `BgJobStatus`，
 * `taskId` 一定是 `job:<id>`。
 */
export interface BgJobRow extends BgServer {
	kind: "job";
	taskId: string;
	status: BgJobStatus;
	/** 注册表里的裸 id（`taskId` 去掉 `job:` 前缀后的那份，聊天卡/转录派生用它当身份）。 */
	id: string;
}
