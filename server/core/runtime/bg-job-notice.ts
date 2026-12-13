/**
 * 后台任务状态通知的**唯一文案 + 载荷**：注册表快照 → 「给人/模型看的正文」+「给面板派生的 job 行」。
 *
 * 为什么要单独一层：投递点有两个 —— 宿主 `BackgroundTaskService`（所有引擎的活路径）与
 * `createCoreBackground` 的独立用法（`host-faces` 的 `onJobExit` / `onJobNotify`）。
 * 两边各自拼一遍文案，措辞与载荷形状迟早会漂。
 *
 * 纯函数，不碰 IO、不抛错。
 */
import { bgJobRow, type BgJobRowInput } from "./bg-job-row.js";
import { BG_TASK_NOTIFICATION_TYPE, type BgJobRow } from "./protocol-background.js";

export interface BgJobNotice {
	/** custom 消息的 `customType`（与前端 `collectBgTasks` 同一个字）。 */
	customType: string;
	/** 正文：人看得到，也进模型上下文。 */
	text: string;
	/** 载荷：`{ job }`，与工具回执的 `details.job` 同形。 */
	details: { job: BgJobRow };
	/** 是否触发 AI 回合（终态完成通知为 true：空闲起新一轮，运行中插队 steer）。 */
	triggerTurn?: boolean;
}

/** 收场原因 → 人话（`killed` 只来自用户停止；超时 / 看门狗 / 起不来算失败）。 */
function exitStatusText(job: BgJobRowInput): string {
	const code = job.exitCode ?? "null";
	if (job.reason === "timeout") return `timed out (exit=${code})`;
	if (job.reason === "idle") return `idle timeout (exit=${code})`;
	if (job.reason === "killed") return `killed (exit=${code})`;
	if (job.reason === "spawn-error") return `failed to start (exit=${code})`;
	return `exited with code ${code}`;
}

/** 终态通知（正常退出 / 超时 / 空闲 / 被停 / 起不来都走它）。 */
export function jobExitNotice(job: BgJobRowInput, tail?: string): BgJobNotice {
	const head = `[Background job ${job.id} ${exitStatusText(job)}]\nCommand: ${job.command}\nLog: ${job.logPath ?? job.outputPath ?? ""}`;
	const body = tail?.trim() ? `\nLast output:\n${tail.trim()}` : "";
	return {
		customType: BG_TASK_NOTIFICATION_TYPE,
		text: `${head}${body}`,
		details: { job: bgJobRow(job) },
		triggerTurn: true,
	};
}

/** 启动通知（面板/脚本新起的任务）：让「本对话的后台任务」当场就有这一条。 */
export function jobStartNotice(job: BgJobRowInput): BgJobNotice {
	return {
		customType: BG_TASK_NOTIFICATION_TYPE,
		text: `[Background job ${job.id} started]\nCommand: ${job.command}\nLog: ${job.logPath ?? job.outputPath ?? ""}`,
		details: { job: bgJobRow(job) },
	};
}

/** 进度通知（运行满 `notificationTimeoutSec` 仍未结束；只提醒，不杀进程）。 */
export function jobProgressNotice(job: BgJobRowInput, elapsedSec: number, tail?: string): BgJobNotice {
	const head = `[Background job ${job.id} still running after ${Math.max(1, Math.round(elapsedSec))}s]\nCommand: ${job.command}\nLog: ${job.logPath ?? job.outputPath ?? ""}`;
	const body = tail?.trim() ? `\nRecent output:\n${tail.trim()}` : "";
	return {
		customType: BG_TASK_NOTIFICATION_TYPE,
		text: `${head}${body}`,
		details: { job: bgJobRow(job) },
	};
}
