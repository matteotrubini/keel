import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bgJobRow } from "../../bg-job-row.js";
import type { BackgroundToolPort } from "../../contracts/background.js";
import { BG_TASK_TOOL_NAME } from "../../tool-names.js";

const parameters = Type.Object({
	action: Type.String(),
	jobId: Type.Optional(Type.String()),
	tailLines: Type.Optional(Type.Integer()),
	incremental: Type.Optional(Type.Boolean()),
	input: Type.Optional(Type.String()),
});

export function makeBgTaskTool(options: {
	background: () => BackgroundToolPort | undefined;
	/**
	 * 增量读的游标归属（对话 id）。同一份 `bg-tasks` 日志可能被两个对话同时轮询，
	 * 共用一条游标就会互相偷输出（A 读过的，B 再也看不到）。
	 */
	conversation?: () => string | undefined;
}): ToolDefinition {
	return defineTool<typeof parameters, Record<string, unknown>>({
		name: BG_TASK_TOOL_NAME,
		label: "Background Tasks",
		// 「host-registered」是刻意的：外部引擎（Claude/Codex…）的 bash 是它自己的，那些后台任务不在宿主注册表里，
		// 不写清这一点模型会拿它去管一个我们根本看不见的后台进程。
		description:
			"Inspect, tail, send stdin to, or stop host-registered background jobs (bash background=true, waitMs promotion, or panel scripts).",
		promptSnippet: "list, tail, send input to, or stop host background jobs",
		promptGuidelines: [
			"Prefer bg_task(action='status', incremental=true) when polling a running job to avoid re-reading old output",
			"Prefer bg_task(action='status'/'kill') over raw ps/kill commands when managing background jobs",
		],
		parameters,
		execute: async (_toolCallId, rawInput) => {
			const bg = options.background();
			if (!bg) throw new Error("Background task port is unavailable");
			const input = (rawInput ?? {}) as {
				action?: string;
				jobId?: string;
				tailLines?: number;
				incremental?: boolean;
				input?: string;
			};
			const action = String(input.action ?? "").trim();

			if (action === "list") {
				const jobs = bg.listJobs?.() ?? [];
				// details 用**规范 job 行**（`bgJobRow`）：前端只按这个形状认任务，不按工具名。
				const details = { action, jobs: jobs.map((j) => bgJobRow(j)) };
				const text = jobs.length
					? jobs
							.map(
								(j) =>
									`${j.id} (pid ${j.pid}) — ${j.command}\n  since: ${new Date(j.since).toISOString()}\n  log: ${j.logPath}`,
							)
							.join("\n")
					: "No host-registered background jobs are running.";
				return { content: [{ type: "text", text }], details };
			}

			if (action === "status") {
				const jobId = String(input.jobId ?? "").trim();
				if (!jobId) throw new Error("action='status' requires jobId");
				const tailLines =
					typeof input.tailLines === "number" && Number.isFinite(input.tailLines)
						? Math.max(1, Math.min(200, Math.floor(input.tailLines)))
						: 40;
				const incremental = input.incremental === true;
				const consumer = options.conversation?.() || undefined;
				const res = bg.getJobStatus?.(jobId, tailLines, { incremental, ...(consumer ? { consumer } : {}) });
				if (!res || !res.ok || !res.job) {
					return {
						content: [{ type: "text", text: res?.error ?? `Job "${jobId}" not found` }],
						details: { action, jobId, found: false },
					};
				}
				const j = res.job;
				const outputLabel = incremental ? "New output" : "Tail";
				const emptyLabel = incremental ? "(no new output)" : "(no output yet)";
				const text = [
					`Job ${j.id} (pid ${j.pid}, state=${j.state})`,
					`Command: ${j.command}`,
					`Log: ${j.logPath}`,
					res.tail?.trim() ? `${outputLabel}:\n${res.tail.trim()}` : emptyLabel,
				].join("\n");
				return {
					content: [{ type: "text", text }],
					details: { action, jobId, found: true, incremental, job: bgJobRow(j), tail: res.tail ?? "" },
				};
			}

			if (action === "send_input") {
				const jobId = String(input.jobId ?? "").trim();
				if (!jobId) throw new Error("action='send_input' requires jobId");
				if (input.input === undefined) throw new Error("action='send_input' requires input");
				const res = bg.sendJobInput?.(jobId, String(input.input)) ?? {
					ok: false,
					error: "sendJobInput is unavailable",
				};
				if (!res.ok) {
					return {
						content: [{ type: "text", text: res.error ?? `Failed to send input to "${jobId}"` }],
						details: { action, jobId, ok: false },
					};
				}
				return {
					content: [{ type: "text", text: `Sent input to background job "${jobId}".` }],
					details: { action, jobId, ok: true },
				};
			}

			if (action === "kill") {
				const jobId = String(input.jobId ?? "").trim();
				if (!jobId) throw new Error("action='kill' requires jobId");
				const res = await bg.killJob?.(jobId);
				if (!res?.ok) {
					return {
						content: [{ type: "text", text: `Job "${jobId}" not found or already exited.` }],
						details: { action, jobId, ok: false },
					};
				}
				const text = res.timedOut
					? `Job "${jobId}" stop timed out; force-removed from list.`
					: `Stopped background job "${jobId}".`;
				// details 必须带**停完之后的 job 行**：面板从转录派生，只回 `ok:true` 会让它停在 running
				// （启动时那条 running 证据没人覆盖）。拿不到就以现状为准（不编一个终态）。
				const after = bg.getJobStatus?.(jobId, 1);
				const jobRow = after?.ok && after.job ? bgJobRow(after.job) : undefined;
				return {
					content: [{ type: "text", text }],
					details: {
						action,
						jobId,
						ok: true,
						timedOut: Boolean(res.timedOut),
						...(jobRow ? { job: jobRow } : {}),
					},
				};
			}

			throw new Error(`Unsupported bg_task action "${action}"; expected "list", "status", "send_input", or "kill"`);
		},
	});
}
