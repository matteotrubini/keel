/**
 * `bgJobRow()` 是后台 job 行的**唯一投影器**（守卫见 AGENTS.md「后台任务」行）：
 *   · 注册表原生快照（`BgTaskSnapshot`：status/name/startTime/outputPath）
 *   · 旧字段名（`state`/`label`/`since`/`logPath`）：内核契约 `BackgroundJobInfo` 仍是这套叫法，
 *     投影器必须把两种入参投影出**同一种行**——这就是「形状统一」的可执行定义。
 * 另一半在前端：`bgTaskFromJobRow()` / `bgTaskEntriesFromToolResult()` 只按形状认任务。
 */
import { describe, expect, it } from "vitest";
import { bgJobRow, bgJobStatusOf } from "../../server/core/runtime/bg-job-row.js";
import { jobExitNotice } from "../../server/core/runtime/bg-job-notice.js";
import { JOB_TASK_PREFIX } from "../../server/core/runtime/protocol.js";
import { bgTaskEntriesFromDetails, bgTaskFromJobRow } from "../../web/src/bg-task-notification.js";
import { bgTaskEntriesFromToolResult } from "../../web/src/bg-task-registry.js";
import { backgroundJobRow } from "../../server/background-task-service.js";

const base = {
	id: "j1",
	command: "npm run dev",
	cwd: "/repo",
	origin: "conv-9",
	pid: 42,
};

describe("bgJobRow：两种入参 → 同一行", () => {
	it("注册表原生快照", () => {
		const row = bgJobRow({
			...base,
			status: "running",
			name: "dev",
			startTime: 1_000,
			outputPath: "/tmp/j1.log",
			exitCode: null,
		});
		expect(row).toEqual({
			kind: "job",
			taskId: "job:j1",
			id: "j1",
			pid: 42,
			since: 1_000,
			name: "dev",
			command: "npm run dev",
			status: "running",
			origin: "conv-9",
			logPath: "/tmp/j1.log",
		});
	});

	it("兼容面快照（无 status，靠 state 推断）投影出完全相同的行", () => {
		const row = bgJobRow({
			...base,
			state: "running",
			label: "dev",
			since: 1_000,
			logPath: "/tmp/j1.log",
			exitCode: null,
		});
		expect(row).toEqual(
			bgJobRow({ ...base, status: "running", name: "dev", startTime: 1_000, outputPath: "/tmp/j1.log" }),
		);
	});

	it("宿主侧的便利函数只是转出同一个实现（原生快照直接吃）", () => {
		const native = {
			...base,
			status: "running" as const,
			name: "server",
			startTime: 5,
			outputPath: "/tmp/j2.log",
			metadataPath: "/tmp/j2.json",
			notified: false,
			bytesWritten: 0,
			timeoutSec: 0,
			exitCode: null,
		};
		expect(backgroundJobRow(native)).toEqual(bgJobRow(native));
	});
});

describe("bgJobStatusOf：状态词表只有一份", () => {
	it("killed 只来自用户停止", () => {
		expect(bgJobStatusOf({ ...base, state: "exited", reason: "killed", exitCode: null })).toBe("killed");
	});

	it("超时 / 看门狗 / 起不来一律算 failed", () => {
		for (const reason of ["timeout", "idle", "spawn-error"]) {
			expect(bgJobStatusOf({ ...base, state: "exited", reason, exitCode: 0 })).toBe("failed");
		}
	});

	it("正常退出按退出码分 completed / failed", () => {
		expect(bgJobStatusOf({ ...base, state: "exited", reason: "exit", exitCode: 0 })).toBe("completed");
		expect(bgJobStatusOf({ ...base, state: "exited", reason: "exit", exitCode: 2 })).toBe("failed");
	});

	it("status 优先于 state 推断；两个都没有 = 运行中（旧 list() 只列运行中的行）", () => {
		expect(bgJobStatusOf({ ...base, status: "killed", state: "running" })).toBe("killed");
		expect(bgJobStatusOf(base)).toBe("running");
	});
});

describe("job 行 → 聊天/面板条目", () => {
	const row = bgJobRow({
		...base,
		status: "failed",
		name: "dev",
		startTime: 1_000,
		endTime: 9_000,
		exitCode: 2,
		outputPath: "/tmp/j1.log",
		error: "boom",
	});

	it("字段名对齐（logPath → outputPath、since → startedAt）", () => {
		expect(bgTaskFromJobRow(row)).toEqual({
			id: "j1",
			// 停止用的回传 token 一并带过来：面板靠它判断这条任务能不能主动停。
			taskId: "job:j1",
			name: "dev",
			status: "failed",
			outputPath: "/tmp/j1.log",
			command: "npm run dev",
			exitCode: 2,
			error: "boom",
			startedAt: 1_000,
			endedAt: 9_000,
			pid: 42,
		});
	});

	it("认不出形状就返回 null（不造半截卡片）", () => {
		expect(bgTaskFromJobRow(undefined)).toBeNull();
		expect(bgTaskFromJobRow({ kind: "plugin", taskId: "notes", since: 1 })).toBeNull();
		expect(bgTaskFromJobRow({ command: "npm run dev" })).toBeNull();
	});

	it("任何工具名只要 details 是这个形状就能出卡片", () => {
		for (const toolName of ["bash", "bg_task", "某个未来工具"]) {
			expect(bgTaskEntriesFromToolResult({ toolName, details: { job: row } })).toHaveLength(1);
		}
	});
});

describe("job: 前缀单源", () => {
	it("协议里只有一份，投影行与解析方都用它", () => {
		expect(JOB_TASK_PREFIX).toBe("job:");
		expect(bgJobRow(base).taskId.startsWith(JOB_TASK_PREFIX)).toBe(true);
	});
});

describe("服务端通知载荷 → 前端派生（形状契约端到端）", () => {
	it("启动那颗 + 终态那颗必须能把任务从 running 推进到终态", () => {
		// 这里的载荷是 serve 端真正发的那两个函数，不是手写的对象：形状一漂就红。
		const compat = {
			...base,
			label: "dev",
			clientId: "cl-1",
			since: 1_000,
			logPath: "/tmp/j1.log",
		};
		const started = bgJobRow({ ...compat, state: "running", exitCode: null });
		const ended = jobExitNotice({ ...compat, state: "exited", exitCode: 0, reason: "exit" }, "listening on 3000");

		const before = bgTaskEntriesFromToolResult({ toolName: "bash", details: { job: started } });
		expect(before[0]).toMatchObject({ id: "j1", status: "running", taskId: "job:j1" });

		const after = bgTaskEntriesFromDetails(ended.details);
		expect(after[0]).toMatchObject({
			id: "j1",
			status: "completed",
			taskId: "job:j1",
			outputPath: "/tmp/j1.log",
		});

		// 面板看到的最终状态：后到的终态证据覆盖启动那颗。
		expect(bgTaskFromJobRow(ended.details.job)?.status).toBe("completed");
		expect(ended.text).toContain("Last output:");
	});
});
