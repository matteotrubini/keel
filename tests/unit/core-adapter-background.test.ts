import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../server/protocol.js";
import type { BackgroundJobsPort } from "../../server/bg-tasks/index.js";
import { bgJobRow } from "../../server/core/runtime/bg-job-row.js";

/**
 * 宿主后台任务适配器：`BackgroundRows`（真叶子：行聚合 + 清理节拍）+ 后台任务注册表（替身：真实现会 spawn 进程）。
 * 端口行相关的行为由真叶子跑，job 行只钉「适配器怎么装配、参数怎么传」，两边合起来覆盖 7 个成员（第 8 个 `abortBash` 不在这张端口上：句柄表与中止都在内核）。
 */
const h = vi.hoisted(() => ({
	/** 面板行聚合器的实例（断言 sink 接线用）。 */
	trackers: [] as any[],
	taskKills: [] as string[],
	taskKillResult: true,
	scripts: [] as any[],
	restarts: [] as string[],
	starts: [] as any[],
	listed: [] as any[],
	listedAll: undefined as any[] | undefined,
	forgotten: [] as string[],
	killAndWait: [] as string[],
	killAndWaitResult: { ok: true, exited: true, timedOut: false },
	getIds: [] as string[],
	snapshot: undefined as any,
	killIds: [] as string[],
	killAllResult: [] as string[],
	killAllCalls: 0,
	disposed: 0,
	startError: "",
}));

vi.mock("../../server/bg-servers.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../server/bg-servers.js")>();
	return {
		...real,
		BackgroundRows: class extends real.BackgroundRows {
			constructor(opts: any) {
				super(opts);
				h.trackers.push(this);
			}
		},
	};
});

vi.mock("../../server/bg-tasks/index.js", async (importOriginal) => {
	// 工具面（`backgroundToolFace`）用真实现：它只是「前缀 + 四个方法」的翻译，不 spawn 任何东西；
	// 注册表本身仍由下面的 `fakeJobs` 替身提供。
	const real = await importOriginal<typeof import("../../server/bg-tasks/index.js")>();
	return { ...real, JOB_TASK_PREFIX: "job:" };
});

/** 注册表视图的替身（工具面：起任务 / 读尾 / 增量 / 停）。 */
const fakeJobs = {
	start(spec: any) {
		if (h.startError) throw new Error(h.startError);
		h.starts.push(spec);
		return { id: `j${h.starts.length}` };
	},
	awaitFirstOutput: async () => "",
	list() {
		return h.listed;
	},
	listAll() {
		return h.listedAll ?? h.listed;
	},
	forget(id: string) {
		h.forgotten.push(id);
		return true;
	},
	get(id: string) {
		h.getIds.push(id);
		return h.snapshot;
	},
	kill(id: string) {
		h.killIds.push(id);
		return true;
	},
	killAndWait(id: string) {
		h.killAndWait.push(id);
		return Promise.resolve(h.killAndWaitResult);
	},
	killAll() {
		h.killAllCalls++;
		return h.killAllResult;
	},
	readNew: () => "",
	tail: () => "",
	writeInput: () => ({ ok: true }),
	runJobWithWait: async (spec: any) => ({ completed: true, job: spec, output: "" }),
	dispose() {
		h.disposed++;
	},
};

const { createCoreBackground } = await import("../../server/core-background-adapter.js");

type Sinks = Partial<Parameters<typeof createCoreBackground>[0]>;

/**
 * 宿主任务服务的替身：**人操作**（起脚本 / 重启 / 停 job）在这里记账，`rows` 提供面板 job 行。
 * 适配器自己不再实现这几件事（单源在 `server/background-task-service.ts`，由它自己的单测覆盖）。
 */
function fakeTasks() {
	return {
		registryFor: () => fakeJobs as unknown as BackgroundJobsPort,
		rows: (_clientId: string) => h.listed.map((job) => bgJobRow(job)),
		killAllJobs: (_clientId: string) => {
			h.killAllCalls++;
			return h.killAllResult;
		},
		pruneFinishedJobs: () => [],
		startScript: (clientId: string, script: string, cwd?: string) => {
			h.scripts.push({ clientId, script, ...(cwd === undefined ? {} : { cwd }) });
		},
		restartJob: (clientId: string, taskId: string) => {
			h.restarts.push(`${clientId}|${taskId}`);
		},
		killJob: async (clientId: string, taskId: string) => {
			h.taskKills.push(`${clientId}|${taskId}`);
			return h.taskKillResult;
		},
	};
}

function makePort(overrides: Sinks = {}) {
	const frames: ServerMessage[] = [];
	let flushes = 0;
	const port = createCoreBackground({
		clientId: "client-1",
		tasks: fakeTasks(),
		emit: (msg) => frames.push(msg),
		flushSnapshot: () => {
			flushes++;
		},
		isDisposed: () => false,
		getCwd: () => "/work/project",
		activeConversationId: () => "conv-1",
		cleanupMinutes: () => 0,
		...overrides,
	});
	return {
		port,
		frames,
		notices: () => frames.flatMap((msg) => (msg.type === "notice" ? [msg] : [])),
		bgFrames: () => frames.flatMap((msg) => (msg.type === "bg_servers" ? [msg.servers] : [])),
		flushes: () => flushes,
	};
}

beforeEach(() => {
	h.trackers.length = 0;
	h.taskKills.length = 0;
	h.taskKillResult = true;
	h.scripts.length = 0;
	h.restarts.length = 0;
	h.starts.length = 0;
	h.listed.length = 0;
	h.listedAll = undefined;
	h.forgotten.length = 0;
	h.killAndWait.length = 0;
	h.killAndWaitResult = { ok: true, exited: true, timedOut: false };
	h.getIds.length = 0;
	h.snapshot = undefined;
	h.killIds.length = 0;
	h.killAllResult = [];
	h.killAllCalls = 0;
	h.disposed = 0;
	h.startError = "";
});

afterEach(() => {
	vi.useRealTimers();
});

describe("后台任务适配器：装配", () => {
	it("面板的三个取值 sink 直通宿主：cleanupMinutes / killAllJobs / jobs 行", () => {
		const opts = { cleanupMinutes: () => 12, getCwd: () => "/work/other" };
		const { port } = makePort(opts);
		const trackerOpts = (h.trackers.at(-1) as any).opts;
		expect(trackerOpts.cleanupMinutes()).toBe(12);
		h.killAllResult = ["a"];
		expect(trackerOpts.killAllJobs()).toEqual(["a"]);
		expect(h.killAllCalls).toBe(1);
		h.listed = [
			{ id: "abc", pid: 11, since: 5, label: "dev", command: "npm run dev", origin: "conv-9", logPath: "/l/abc.log" },
		];
		expect(trackerOpts.jobs()).toEqual([
			{
				kind: "job",
				taskId: "job:abc",
				id: "abc",
				pid: 11,
				since: 5,
				name: "dev",
				command: "npm run dev",
				status: "running",
				origin: "conv-9",
				logPath: "/l/abc.log",
			},
		]);
		port.dispose();
	});

	it("通道已关时自动清理作罢（不再扫端口）：cleanupMinutes 对已关闭的通道返回 0", () => {
		const { port } = makePort({ isDisposed: () => true, cleanupMinutes: () => 12 });
		expect((h.trackers.at(-1) as any).opts.cleanupMinutes()).toBe(0);
		port.dispose();
	});

	it("插件常驻任务行只在给了 pluginTasks 时接上（没给 = 面板上没有这一类行，不凭空造空数组）", () => {
		makePort();
		expect((h.trackers.at(-1) as any).opts.pluginTasks).toBeUndefined();
		const { port } = makePort({ pluginTasks: () => [{ taskId: "notes", since: 1 }] });
		expect((h.trackers.at(-1) as any).opts.pluginTasks()).toEqual([{ taskId: "notes", since: 1 }]);
		port.dispose();
	});
});

describe("后台任务适配器：7 个成员", () => {
	it("listBgServers：只重投影一帧（不再扫端口），job 行在帧里", async () => {
		const { port, bgFrames } = makePort();
		h.listed = [{ id: "abc", pid: 11, since: 5, label: "dev", command: "npm run dev", logPath: "/l/abc.log" }];
		await port.listBgServers();
		expect(bgFrames()).toEqual([
			[
				{
					kind: "job",
					taskId: "job:abc",
					id: "abc",
					pid: 11,
					since: 5,
					name: "dev",
					command: "npm run dev",
					status: "running",
					logPath: "/l/abc.log",
				},
			],
		]);
		port.dispose();
	});

	it("killBackgroundServer(job:)：整条交给宿主任务服务（notice/转录在那边），适配器只补帧", async () => {
		vi.useFakeTimers();
		const { port, bgFrames, notices, flushes } = makePort();
		await expect(port.killBackgroundServer("job:j1")).resolves.toBe(true);
		// 前缀原样交给服务（服务自己解析 `job:`，适配器不再各写一遍 slice）。
		expect(h.taskKills).toEqual(["client-1|job:j1"]);
		expect(notices()).toEqual([]);
		expect(bgFrames()).toHaveLength(1);
		expect(flushes()).toBe(1);
		vi.advanceTimersByTime(2000);
		expect(bgFrames()).toHaveLength(2);
		port.dispose();
	});

	it("killBackgroundServer(job:)：返回值按宿主服务的结论（解释性 notice 不在这里重写）", async () => {
		h.taskKillResult = false;
		const { port, notices } = makePort();
		await expect(port.killBackgroundServer("job:gone")).resolves.toBe(false);
		expect(notices()).toEqual([]);
		port.dispose();
	});

	it("killBackgroundServer(plugin)：taskId 原样交给 stopBgTask；没接该能力时按「不存在」解释", async () => {
		const seen: string[] = [];
		const withStop = makePort({
			stopBgTask: (taskId) => {
				seen.push(taskId);
				return true;
			},
		});
		await expect(withStop.port.killBackgroundServer("plugin-task")).resolves.toBe(true);
		expect(seen).toEqual(["plugin-task"]);
		expect(withStop.notices()).toEqual([]);
		expect(withStop.bgFrames()).toHaveLength(1);
		withStop.port.dispose();

		const bare = makePort();
		await expect(bare.port.killBackgroundServer("plugin-task")).resolves.toBe(false);
		expect(bare.notices().map((n) => n.text)).toEqual(["后台任务「plugin-task」不存在或已结束"]);
		bare.port.dispose();
	});

	it("killBackgroundServer()：什么都不给就不动（兜底 false）", async () => {
		const { port, frames } = makePort();
		await expect(port.killBackgroundServer()).resolves.toBe(false);
		expect(frames).toEqual([]);
		port.dispose();
	});

	it("killAllBackgroundServers：只收 job 行，返回值带 job: 前缀", async () => {
		const { port } = makePort();
		h.killAllResult = ["abc"];
		await expect(port.killAllBackgroundServers()).resolves.toEqual(["job:abc"]);
		expect(h.killAllCalls).toBe(1);
		port.dispose();
	});

	it("startBgScript：原样转给宿主任务服务（校验 / 解析 package.json / notice 都在那边）", () => {
		const { port, frames } = makePort();
		port.startBgScript("dev", "/work/project");
		expect(h.scripts).toEqual([{ clientId: "client-1", script: "dev", cwd: "/work/project" }]);
		// 适配器不自己发 notice、不自己推帧：那些副作用归服务。
		expect(frames).toEqual([]);
		port.dispose();
	});

	it("restartBgJob：原样转给宿主任务服务（非 job: 前缀由服务忽略）", () => {
		const { port, frames } = makePort();
		port.restartBgJob("job:abc");
		expect(h.restarts).toEqual(["client-1|job:abc"]);
		expect(frames).toEqual([]);
		port.dispose();
	});

	it("cleanBackgroundLeftovers：阈值解析 入参 > 设置项 > 兜底 30 分钟，全部走宿主", async () => {
		const cases: Array<[number | undefined, number, string]> = [
			[5, 0, "阈值 5 分钟"],
			[undefined, 10, "阈值 10 分钟"],
			[0, 0, "阈值 30 分钟"],
		];
		for (const [override, policy, expected] of cases) {
			const { port, notices } = makePort({ cleanupMinutes: () => policy });
			await expect(port.cleanBackgroundLeftovers(override)).resolves.toEqual([]);
			expect(notices().at(-1)?.text).toContain(expected);
			port.dispose();
		}
	});

	it("dispose：只停面板定时器，不动共享注册表（任务归属进程级单例）", () => {
		const { port } = makePort();
		port.dispose();
		expect(h.disposed).toBe(0);
	});

	it("工具面走注册表视图：listJobs 只回运行中的（经 toJobInfo 翻成内核字段名），killJob 去前缀后 killAndWait", async () => {
		const { port } = makePort();
		h.listed = [
			{
				id: "abc",
				name: "dev",
				command: "npm run dev",
				status: "running",
				cwd: "/work/project",
				outputPath: "/tmp/abc.output",
				metadataPath: "/tmp/abc.json",
				startTime: 7,
				notified: false,
				bytesWritten: 0,
				timeoutSec: 0,
				pid: 4321,
			},
		];
		expect(port.listJobs?.()).toEqual([
			{
				id: "abc",
				pid: 4321,
				command: "npm run dev",
				label: "dev",
				cwd: "/work/project",
				since: 7,
				logPath: "/tmp/abc.output",
				state: "running",
				exitCode: null,
			},
		]);
		// 契约只有 `{ ok, timedOut }`（`BackgroundToolPort`）：`exited` 是实现细节，不再从工具面漏出去。
		await expect(port.killJob?.("job:abc")).resolves.toEqual({ ok: true, timedOut: false });
		expect(h.killAndWait).toEqual(["abc"]);
		port.dispose();
	});

	it("startJob 回的是首屏等待**之后**的真值：600ms 内就退出的命令不报「started / running」", async () => {
		const { port } = makePort();
		// 启动瞬间的快照说 running，等首屏回来时进程已经退出：以注册表此刻的真值为准。
		h.snapshot = { id: "j1", state: "exited", exitCode: 127, reason: "exit", command: "nope" };
		const job = await port.startJob?.({ command: "nope", cwd: "/tmp" });
		expect(h.getIds).toEqual(["j1"]);
		expect(job?.state).toBe("exited");
		expect(job?.exitCode).toBe(127);
		port.dispose();
	});
});
