import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskService } from "../../server/background-task-service.js";
import {
	BgTaskRegistry,
	ClientJobs,
	disposeBackgroundTaskHost,
	type BgTaskSnapshot,
} from "../../server/bg-tasks/index.js";
import { createCoreBackground } from "../../server/core-background-adapter.js";
import { makeBgTaskTool } from "../../server/core/runtime/adapters/tools/bg-task.js";
import { createGuardedBuiltinTools } from "../../server/core/runtime/adapters/tools/guarded.js";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-task-test-"));
	tempDirs.push(dir);
	return dir;
}

describe("注册表 notificationTimeoutSec & awaitCompletionOrTimeout", () => {
	it("同步 waitMs 内完成时返回输出且不重复触发 onTerminal", async () => {
		const dir = makeDir();
		const exits: BgTaskSnapshot[] = [];
		const registry = new BgTaskRegistry({
			dir: () => join(dir, "jobs"),
			onTerminal: (job) => exits.push(job),
		});
		const jobs = new ClientJobs(registry);
		try {
			const job = jobs.start({
				command: "echo hello-sync",
				cwd: dir,
				origin: "conv-1",
			});
			const res = await jobs.awaitCompletionOrTimeout(job.id, 5000);
			expect(res.completed).toBe(true);
			expect(res.tail).toContain("hello-sync");
			expect(exits).toEqual([]);
		} finally {
			await registry.dispose();
		}
	});

	it("超过 waitMs 自动转后台，结束后触发一次 onTerminal", async () => {
		const dir = makeDir();
		const exits: Array<{ job: BgTaskSnapshot; tail: string }> = [];
		const registry = new BgTaskRegistry({
			dir: () => join(dir, "jobs"),
			onTerminal: (job, tail) => exits.push({ job, tail }),
		});
		const jobs = new ClientJobs(registry);
		try {
			const job = jobs.start({
				command: "echo step1 && sleep 0.4 && echo step2",
				cwd: dir,
				origin: "conv-2",
			});
			const res = await jobs.awaitCompletionOrTimeout(job.id, 80);
			expect(res.completed).toBe(false);
			expect(jobs.list().some((j) => j.id === job.id)).toBe(true);

			await vi.waitFor(() => expect(exits.length).toBe(1), { timeout: 3000 });
			expect(exits[0].job.id).toBe(job.id);
			expect(exits[0].job.origin).toBe("conv-2");
			expect(exits[0].tail).toContain("step2");
		} finally {
			await registry.dispose();
		}
	});

	it("notificationTimeoutSec 到期触发 onProgress 且不杀进程", async () => {
		const dir = makeDir();
		const notifies: Array<{ job: BgTaskSnapshot; tail: string }> = [];
		const exits: BgTaskSnapshot[] = [];
		const registry = new BgTaskRegistry({
			dir: () => join(dir, "jobs"),
			onProgress: (job, tail) => notifies.push({ job, tail }),
			onTerminal: (job) => exits.push(job),
		});
		const jobs = new ClientJobs(registry);
		try {
			jobs.start({
				command: "echo running-tick && sleep 1.4 && echo done-tick",
				cwd: dir,
				notificationTimeoutSec: 1,
				origin: "conv-3",
			});
			await vi.waitFor(() => expect(notifies.length).toBe(1), { timeout: 3000 });
			expect(notifies[0].job.status).toBe("running");
			expect(notifies[0].tail).toContain("running-tick");
			await vi.waitFor(() => expect(exits.length).toBe(1), { timeout: 3000 });
			expect(notifies.length).toBe(1);
		} finally {
			await registry.dispose();
		}
	});
});

describe("bg_task 与 bash waitMs/background 集成", () => {
	it("bash background=true 启动后可用 bg_task list/status/kill 管理", async () => {
		const dir = makeDir();
		// 任务面归宿主服务（注册表单例按 dataDir 分开），适配器不再自建第二份注册表。
		const tasks = new BackgroundTaskService({ dataDir: dir, getSession: () => undefined });
		const bg = createCoreBackground({
			clientId: "client-bg",
			tasks,
			emit: () => {},
			flushSnapshot: () => {},
			isDisposed: () => false,
			getCwd: () => dir,
			activeConversationId: () => "conv-bg",
			cleanupMinutes: () => 0,
		});
		try {
			const tools = createGuardedBuiltinTools({
				cwd: dir,
				getLang: () => "en",
				askApproval: async () => ({ decision: "approve" }),
				conversationId: () => "conv-bg",
				background: () => bg,
			});
			const bash = tools.find((t) => t.name === "bash")!;
			const bgTask = makeBgTaskTool({ background: () => bg });

			const started = (await bash.execute(
				"c1",
				{ command: "echo started-line && sleep 10", background: true } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { details: { jobId: string; job?: { id: string; taskId: string; status: string } } };
			expect(started.details.jobId).toBeTruthy();
			// 回执必须带 job 行：面板「本对话的后台任务」只从 `details.job` 派生，缺了它
			// 任务在**运行期间**不进对话内列表（只能等终态通知才出现）。
			expect(started.details.job).toMatchObject({
				id: started.details.jobId,
				taskId: `job:${started.details.jobId}`,
				status: "running",
			});

			const listed = (await bgTask.execute(
				"c2",
				{ action: "list" } as never,
				undefined,
				undefined,
				undefined as never,
			)) as {
				details: { jobs: Array<{ id: string }> };
			};
			expect(listed.details.jobs.some((j) => j.id === started.details.jobId)).toBe(true);

			const status = (await bgTask.execute(
				"c3",
				{ action: "status", jobId: started.details.jobId } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { details: { found: boolean; tail: string } };
			expect(status.details.found).toBe(true);
			expect(status.details.tail).toContain("started-line");

			const killed = (await bgTask.execute(
				"c4",
				{ action: "kill", jobId: started.details.jobId } as never,
				undefined,
				undefined,
				undefined as never,
			)) as {
				details: { ok: boolean; job?: { id: string; status: string; taskId: string; endedAt?: number } };
			};
			expect(killed.details.ok).toBe(true);
			// 回执必须带停完之后的 job 行：面板从转录派生，只回 ok:true 会让它停在 running。
			expect(killed.details.job).toMatchObject({ id: started.details.jobId, status: "killed" });
			expect(killed.details.job?.taskId).toBe(`job:${started.details.jobId}`);
		} finally {
			bg.dispose();
			await disposeBackgroundTaskHost();
		}
	});

	it("bg_task 支持 incremental=true 增量读取与 send_input 写入 stdin", async () => {
		const dir = makeDir();
		const tasks = new BackgroundTaskService({ dataDir: dir, getSession: () => undefined });
		const bg = createCoreBackground({
			clientId: "client-stdin",
			tasks,
			emit: () => {},
			flushSnapshot: () => {},
			isDisposed: () => false,
			getCwd: () => dir,
			activeConversationId: () => "conv-stdin",
			cleanupMinutes: () => 0,
		});
		try {
			const tools = createGuardedBuiltinTools({
				cwd: dir,
				getLang: () => "en",
				askApproval: async () => ({ decision: "approve" }),
				conversationId: () => "conv-stdin",
				background: () => bg,
			});
			const bash = tools.find((t) => t.name === "bash")!;
			const bgTask = makeBgTaskTool({ background: () => bg });

			const started = (await bash.execute(
				"c1",
				{
					command: `node -e "process.stdin.on('data', d => console.log('ECHO:' + d.toString().trim()))"`,
					background: true,
				} as never,
				undefined,
				undefined,
				undefined as never,
			)) as { details: { jobId: string } };
			const jobId = started.details.jobId;

			// 首次增量读取：消费启动头
			await bgTask.execute(
				"c2",
				{ action: "status", jobId, incremental: true } as never,
				undefined,
				undefined,
				undefined as never,
			);
			// 第二次增量读取（无新输出）：应为空
			const empty = (await bgTask.execute(
				"c3",
				{ action: "status", jobId, incremental: true } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { content: Array<{ text: string }>; details: { tail: string } };
			expect(empty.details.tail).toBe("");
			expect(empty.content[0].text).toContain("(no new output)");

			// 发送 stdin
			const sent = (await bgTask.execute(
				"c4",
				{ action: "send_input", jobId, input: "hello-stdin\n" } as never,
				undefined,
				undefined,
				undefined as never,
			)) as { details: { ok: boolean } };
			expect(sent.details.ok).toBe(true);

			await vi.waitFor(
				async () => {
					const inc = (await bgTask.execute(
						"c5",
						{ action: "status", jobId, incremental: true } as never,
						undefined,
						undefined,
						undefined as never,
					)) as { details: { tail: string } };
					expect(inc.details.tail).toContain("ECHO:hello-stdin");
				},
				{ timeout: 3000 },
			);

			await bgTask.execute("c6", { action: "kill", jobId } as never, undefined, undefined, undefined as never);
		} finally {
			bg.dispose();
			await disposeBackgroundTaskHost();
		}
	});
});
