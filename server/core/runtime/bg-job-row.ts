/**
 * job 行的**唯一投影器**：注册表快照 → 协议里的 `BgJobRow`（`kind:"job"` 那一支）。
 *
 * 为什么住在这儿（kernel）而不是宿主：`bg_servers` 帧、`bg_task` 工具回执、`bash({background})` 回执
 * 三个生产者都要发同一种行，而它们分处宿主与内核两侧 —— 投影只允许一处，否则又会长出三套字段名。
 *
 * 为什么入参宽松（同时认注册表原生的 `status/name/startTime/outputPath` 与内核契约的
 * `state/label/since/logPath`）：这两套词表都是既成事实（`BgTaskSnapshot` 在宿主侧、
 * `BackgroundJobInfo` 在内核边界），硬改成一套要动几十处且不带来语义收益；**投影点只有这里一处**，
 * 容忍这两套字段名的成本就只付一次，出参从此是唯一形状。宿主侧的兼容快照层已经删除，
 * 旧名字只在 `toJobInfo()` 一次翻译出现。
 *
 * 红线：纯函数，不读环境、不碰 IO、不抛错（认不出来的状态按 `failed` 收场，不假装running）。
 */
import type { BgJobRow, BgJobStatus } from "./protocol.js";
import { JOB_TASK_PREFIX } from "./protocol.js";

/** 终态原因：与注册表的 `reason` 词表同源。 */
export type BgJobReason = "exit" | "timeout" | "idle" | "killed" | "spawn-error";

/** 投影输入（注册表原生快照与兼容面快照都结构匹配）。 */
export interface BgJobRowInput {
	id: string;
	command: string;
	/** 注册表原生状态（有就以它为准）。 */
	status?: BgJobStatus;
	/** 兼容面二态（没有 `status` 时用来推断）。 */
	state?: "running" | "exited";
	/** 注册表原生任务名 / 兼容面 label。 */
	name?: string;
	label?: string;
	cwd?: string;
	origin?: string;
	clientId?: string;
	pid?: number;
	/** 注册表原生开始时间 / 兼容面 since（毫秒）。 */
	startTime?: number;
	since?: number;
	/** 注册表原生日志路径 / 兼容面 logPath。 */
	outputPath?: string;
	logPath?: string;
	exitCode?: number | null;
	/** 注册表原生结束时间 / 兼容面 endedAt。 */
	endTime?: number;
	endedAt?: number;
	/** 收场原因（`BgJobReason` 的几个词；接口面是 `string`，认不出就按退出码判）。 */
	reason?: string;
	error?: string;
}

/**
 * 状态归一：`status` 优先；没有就由 `state` + `reason` + `exitCode` 推断；两个都没有 = 运行中
 * （旧 `list()` 只返回运行中的行，缺字段不能误判成终态）。
 * `killed` 只来自用户停止；超时 / 看门狗 / 起不来 / 退出码非零一律 `failed`。
 */
export function bgJobStatusOf(input: BgJobRowInput): BgJobStatus {
	if (input.status) return input.status;
	if (input.state !== "exited") return "running";
	if (input.reason === "killed") return "killed";
	if (input.reason === "timeout" || input.reason === "idle" || input.reason === "spawn-error") return "failed";
	return input.exitCode === 0 ? "completed" : "failed";
}

/** 快照 → 面板行（`taskId` 一定带 `job:` 前缀，客户端原样回传用来停止/重启）。 */
export function bgJobRow(input: BgJobRowInput): BgJobRow {
	const startedAt = input.startTime ?? input.since ?? 0;
	const endedAt = input.endTime ?? input.endedAt;
	const logPath = input.logPath ?? input.outputPath ?? "";
	return {
		kind: "job",
		taskId: `${JOB_TASK_PREFIX}${input.id}`,
		id: input.id,
		...(typeof input.pid === "number" && input.pid > 0 ? { pid: input.pid } : {}),
		since: startedAt,
		name: input.name || input.label || input.command,
		command: input.command,
		status: bgJobStatusOf(input),
		...(input.origin ? { origin: input.origin } : {}),
		...(logPath ? { logPath } : {}),
		...(typeof endedAt === "number" && endedAt > 0 ? { endedAt } : {}),
		...(typeof input.exitCode === "number" ? { exitCode: input.exitCode } : {}),
		...(input.error ? { error: input.error } : {}),
	};
}
