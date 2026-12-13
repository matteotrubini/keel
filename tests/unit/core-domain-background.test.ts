import { describe, expect, it } from "vitest";
import type { BackgroundPort } from "../../server/core/runtime/contracts/background.js";
import { CoreEngineNotReadyError } from "../../server/core/runtime/contracts/core-engine-errors.js";
import {
	createBackgroundHandlers,
	type BackgroundHandlers,
} from "../../server/core/runtime/domains/background/handlers.js";

type Call = [name: string, ...args: unknown[]];

function fakeBackground(overrides: Partial<BackgroundPort> = {}): { port: BackgroundPort; calls: Call[] } {
	const calls: Call[] = [];
	const port: BackgroundPort = {
		refreshBgTasks: () => {
			calls.push(["refreshBgTasks"]);
		},
		listBgServers: async () => {
			calls.push(["listBgServers"]);
		},
		killBackgroundServer: async (taskId?: string) => {
			calls.push(["killBackgroundServer", taskId]);
			return true;
		},
		killAllBackgroundServers: async () => {
			calls.push(["killAllBackgroundServers"]);
			return ["job:j1"];
		},
		startBgScript: (script: string, cwd?: string) => {
			calls.push(["startBgScript", script, cwd]);
		},
		restartBgJob: (taskId: string) => {
			calls.push(["restartBgJob", taskId]);
		},
		cleanBackgroundLeftovers: async (minutesOverride?: number) => {
			calls.push(["cleanBackgroundLeftovers", minutesOverride]);
			return ["job:j1"];
		},
		...overrides,
	};
	return { port, calls };
}

const cases: [string, (h: BackgroundHandlers) => unknown, Call][] = [
	["listBgServers", (h) => h.listBgServers(), ["listBgServers"]],
	// 两支都盖：`job:` 行的 taskId / 插件任务的 taskId —— 判别在宿主，内核按位转交不许改动。
	["killBackgroundServer(taskId=job:)", (h) => h.killBackgroundServer("job:j1"), ["killBackgroundServer", "job:j1"]],
	[
		"killBackgroundServer(taskId=plugin)",
		(h) => h.killBackgroundServer("plugin-task"),
		["killBackgroundServer", "plugin-task"],
	],
	["killAllBackgroundServers", (h) => h.killAllBackgroundServers(), ["killAllBackgroundServers"]],
	["startBgScript(script,cwd)", (h) => h.startBgScript("dev", "/work"), ["startBgScript", "dev", "/work"]],
	["startBgScript(script)", (h) => h.startBgScript("dev"), ["startBgScript", "dev", undefined]],
	["restartBgJob", (h) => h.restartBgJob("job:j1"), ["restartBgJob", "job:j1"]],
	["cleanBackgroundLeftovers(minutes)", (h) => h.cleanBackgroundLeftovers(15), ["cleanBackgroundLeftovers", 15]],
	["cleanBackgroundLeftovers()", (h) => h.cleanBackgroundLeftovers(), ["cleanBackgroundLeftovers", undefined]],
];

describe("后台任务 handler（B5）· 7 个按位转发", () => {
	for (const [member, invoke, expected] of cases) {
		it(`${member} → ${expected[0]}(${expected.slice(1).length} 参逐字)`, async () => {
			const { port, calls } = fakeBackground();
			await invoke(createBackgroundHandlers({ background: () => port }));
			expect(calls).toEqual([expected]);
		});
	}

	it("返回值原样透出：是否真停了 / 停掉的行 / 清掉的记录", async () => {
		const { port } = fakeBackground();
		const handlers = createBackgroundHandlers({ background: () => port });
		await expect(handlers.killBackgroundServer("job:j1")).resolves.toBe(true);
		await expect(handlers.killAllBackgroundServers()).resolves.toEqual(["job:j1"]);
		await expect(handlers.cleanBackgroundLeftovers()).resolves.toEqual(["job:j1"]);
	});

	it("端口缺省时 7 个转发成员都同步抛 CoreEngineNotReadyError（register 表口径：不能变 rejected promise）", () => {
		const handlers = createBackgroundHandlers({});
		const silent: string[] = [];
		for (const [member, invoke] of cases) {
			try {
				invoke(handlers);
				silent.push(`${member}（没抛）`);
			} catch (err) {
				if (!(err instanceof CoreEngineNotReadyError)) silent.push(`${member}（抛错类型不对）`);
			}
		}
		expect(silent).toEqual([]);
	});

	it("abortBash 不归宿主端口：端口齐但中止表没接，仍然同步抛（不假装「没有命令在跑」）", () => {
		// 句柄表在工具执行那一侧（`BashKills`）：没有它就无从判断有没有在跑，只能如实报未接。
		const { port, calls } = fakeBackground();
		const handlers = createBackgroundHandlers({ background: () => port });
		expect(() => handlers.abortBash("c-7")).toThrow(CoreEngineNotReadyError);
		expect(calls).toEqual([]);
	});

	it("宿主 reject 不吞：错原样冒泡（停不掉的端口行由宿主发 notice，内核不假装成功）", async () => {
		const { port } = fakeBackground({
			startBgScript: () => {
				throw new Error("spawn failed");
			},
			cleanBackgroundLeftovers: () => Promise.reject(new Error("cleanup failed")),
		});
		const handlers = createBackgroundHandlers({ background: () => port });
		expect(() => handlers.startBgScript("dev")).toThrow("spawn failed");
		await expect(handlers.cleanBackgroundLeftovers(5)).rejects.toThrow("cleanup failed");
	});
});

describe("后台任务状态送进转录（noteStructured）", () => {
	it("正文 + details 一起转给投递口（面板从转录派生，不再只靠 notice）", async () => {
		const seen: Array<[string, string, unknown]> = [];
		const handlers = createBackgroundHandlers({
			background: () => fakeBackground().port,
			deliverNote: async (id, text, structured) => {
				seen.push([id, text, structured]);
			},
		});
		await handlers.noteStructured("conv-9", {
			customType: "background-task-notification",
			text: "[Background job j1 exited with code 0]",
			details: { job: { id: "j1", status: "completed" } },
			triggerTurn: true,
		});
		expect(seen).toEqual([
			[
				"conv-9",
				"[Background job j1 exited with code 0]",
				{
					customType: "background-task-notification",
					details: { job: { id: "j1", status: "completed" } },
					triggerTurn: true,
				},
			],
		]);
	});

	it("投递口没接时同步抛（不假装写入成功）", () => {
		const handlers = createBackgroundHandlers({ background: () => fakeBackground().port });
		expect(() => handlers.noteStructured("conv-9", { customType: "x", text: "t" })).toThrow(CoreEngineNotReadyError);
	});
});
