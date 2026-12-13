/**
 * `bg_task` 工具面的**唯一实现**：core 适配器与 universal 桥都从这里取，不许各写一遍。
 *
 * 为什么要有这一层（issue 级现场）：同一套 `list / status / send_input / kill` 曾经在
 * `server/core-background-adapter.ts` 里写一遍、在 `server/universal/universal-session.ts` 的
 * `background` 桥上又手写一遍 —— 后者用面板行（含端口行）冒充任务列表、`killJob` 写成
 * `{ ok: Boolean(promise) }`（恒为 true，且 promise 悬空）。同一个工具于是「在 A 引擎能停、
 * 在 B 引擎永远报成功」，而类型被 `as unknown as BackgroundPort` 抹平了。
 *
 * 这个窄面的三条口径：
 *   · **`job:` 前缀只在这里剥一次**（`cleanJobId`）：面板回传的是 `job:<id>`，工具调用可能带也可能不带；
 *   · **`status.incremental` 的游标按 `consumer` 分开**（沿用注册表语义，两个对话各读各的）；
 *   · **`kill` 一定 await**：不返回「假成功」，超时如实回 `timedOut`。
 *
 * 纯翻译层：不持状态、不读盘、不 spawn。
 */
import { JOB_TASK_PREFIX } from "./types.js";
import type { BackgroundJobInfo } from "../core/runtime/contracts/background.js";
import { toJobInfo } from "./client.js";
import type { BackgroundJobsPort } from "./port.js";

/**
 * 面板/工具互相传的 job 标识 → 注册表 id。
 * `job:` 是跨端 token（协议单源），面板行一定带它；工具调用可能拿的是裸 id。
 */
export function cleanJobId(id: string): string {
	const raw = String(id ?? "").trim();
	return raw.startsWith(JOB_TASK_PREFIX) ? raw.slice(JOB_TASK_PREFIX.length) : raw;
}

/** 工具面读一条任务的回执（`bg_task action="status"`）。 */
export interface JobStatusResult {
	ok: boolean;
	job?: BackgroundJobInfo;
	tail?: string;
	incremental?: boolean;
	error?: string;
}

/** 工具面停一条任务的回执（`bg_task action="kill"`）。 */
export interface JobKillResult {
	ok: boolean;
	timedOut?: boolean;
}

export interface BackgroundToolFace {
	listJobs(): BackgroundJobInfo[];
	getJobStatus(id: string, tailLines?: number, opts?: { incremental?: boolean; consumer?: string }): JobStatusResult;
	sendJobInput(id: string, input: string): { ok: boolean; error?: string };
	killJob(id: string): Promise<JobKillResult>;
}

export function backgroundToolFace(view: BackgroundJobsPort): BackgroundToolFace {
	return {
		listJobs: () => view.list().map(toJobInfo),

		getJobStatus(id, tailLines = 40, opts = {}) {
			const jobId = cleanJobId(id);
			const job = view.get(jobId);
			// 终态记录也在表里（终态保留是设计），所以「找不到」只意味着这条任务从没存在过 / 已被清除。
			if (!job) return { ok: false, error: `Job "${id}" not found or already exited` };
			const incremental = opts.incremental === true;
			const tail = incremental
				? view.readNew(jobId, { advance: true, ...(opts.consumer ? { consumer: opts.consumer } : {}) })
				: view.tail(jobId, tailLines);
			return { ok: true, job: toJobInfo(job), tail, incremental };
		},

		sendJobInput: (id, input) =>
			view.writeInput?.(cleanJobId(id), input) ?? { ok: false, error: "stdin is not supported" },

		async killJob(id) {
			const result = await view.killAndWait(cleanJobId(id));
			return { ok: result.ok, timedOut: result.timedOut };
		},
	};
}
