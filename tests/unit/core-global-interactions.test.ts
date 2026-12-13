import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";
import { createFakeSettingsStore } from "../helpers/fake-settings-store.js";

const openTurnSession = vi.fn();

vi.mock("../../server/core/runtime/adapters/sdk/index.js", () => ({
	openTurnSession: (...args: unknown[]) => openTurnSession(...args),
}));

const { CoreEngine } = await import("../../server/core/runtime/app/core-engine.js");
type Engine = InstanceType<typeof CoreEngine>;

let root: string;
let engines: Engine[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-core-global-"));
	let opened = 0;
	openTurnSession.mockReset();
	openTurnSession.mockImplementation(async () => {
		opened += 1;
		const session = {
			isStreaming: false,
			sessionFile: undefined,
			messages: [] as unknown[],
			model: { provider: "anthropic", id: "claude" },
			sendUserMessage: vi.fn(async () => {}),
			subscribe: () => () => {},
			dispose: () => {},
		};
		return { session, sessionId: `s${opened}`, dispose: () => {} };
	});
});

afterEach(async () => {
	for (const engine of engines.splice(0)) await engine.disposeAll();
	rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function createEngine(): Engine {
	const engine = new CoreEngine(root, {
		version: "test",
		attach: true,
		agentDir: join(root, "agent"),
		stateStore: createFakeSettingsStore(),
	} as never);
	engines.push(engine);
	return engine;
}

describe("CoreEngine global_interactions (#1049)", () => {
	it("relays unattended questions & approvals, replays on attach/reconnect, resolves by owner, and clears on release", async () => {
		const engine = createEngine();
		const browserFrames: ServerMessage[] = [];
		const lateFrames: ServerMessage[] = [];
		const taskFrames: ServerMessage[] = [];

		await engine.attach("browser-1", (msg) => void browserFrames.push(msg));
		expect(browserFrames.some((m) => m.type === "global_interactions")).toBe(true);

		await engine.attach("scheduler:job1", (msg) => void taskFrames.push(msg));
		// 无人值守客户端自身不收 global_interactions 汇总帧
		expect(taskFrames.some((m) => m.type === "global_interactions")).toBe(false);

		const askWaiters = (engine as any).askWaiters as Map<string, any>;
		const approvalWaiters = (engine as any).approvalWaiters as Map<string, any>;
		const runtimes = (engine as any).runtimes as Map<string, any>;

		const schedRuntime = runtimes.get("scheduler:job1")!;
		const schedConv = schedRuntime.registry.activeConv()!;
		schedConv.meta.title = "Nightly Job";

		// 浏览器自己也挂一个同 id（q-1 / appr-1）的交互，验证按 owner 路由绝不串台
		const browserConv = runtimes.get("browser-1")!.registry.activeConv()!;
		const browserAskPromise = askWaiters
			.get("browser-1")
			.askUser([{ id: "local", question: "Local?" }], new AbortController().signal, browserConv.id);
		const browserApprovalPromise = approvalWaiters.get("browser-1").request({
			conversationId: browserConv.id,
			toolName: "bash",
			params: { command: "ls" },
		});

		const schedAskPromise = askWaiters
			.get("scheduler:job1")
			.askUser([{ id: "q", question: "Proceed?" }], new AbortController().signal, schedConv.id);
		const schedApprovalPromise = approvalWaiters.get("scheduler:job1").request({
			conversationId: schedConv.id,
			toolName: "bash",
			params: { command: "rm -rf tmp" },
			reason: "danger",
		});

		// 浏览器收到带 owner + global:true 的即时帧和 global_interactions 汇总
		expect(
			browserFrames.some(
				(m) =>
					m.type === "question_pending" &&
					m.global === true &&
					m.owner === "scheduler:job1" &&
					m.conversationTitle === "Nightly Job",
			),
		).toBe(true);
		expect(
			browserFrames.some(
				(m) =>
					m.type === "tool_approval_pending" &&
					m.global === true &&
					m.owner === "scheduler:job1" &&
					m.conversationTitle === "Nightly Job",
			),
		).toBe(true);

		const latestSummary = [...browserFrames].reverse().find((m) => m.type === "global_interactions") as Extract<
			ServerMessage,
			{ type: "global_interactions" }
		>;
		expect(latestSummary.questions).toHaveLength(1);
		expect(latestSummary.questions[0]).toMatchObject({
			id: "q-1",
			owner: "scheduler:job1",
			global: true,
			conversationTitle: "Nightly Job",
		});
		expect(latestSummary.approvals).toHaveLength(1);
		expect(latestSummary.approvals[0]).toMatchObject({
			id: "appr-1",
			owner: "scheduler:job1",
			global: true,
			toolName: "bash",
			conversationTitle: "Nightly Job",
		});

		// 后连上来的浏览器标签页与重连都直接拿到完整的 global_interactions
		await engine.attach("browser-2", (msg) => void lateFrames.push(msg));
		const lateSummary = [...lateFrames].reverse().find((m) => m.type === "global_interactions") as Extract<
			ServerMessage,
			{ type: "global_interactions" }
		>;
		expect(lateSummary.questions).toHaveLength(1);
		expect(lateSummary.approvals).toHaveLength(1);

		// 按 owner 结算问题与审批：不影响 browser-1 自己的 q-1 / appr-1
		expect(
			engine.resolveGlobalQuestion("q-1", [{ id: "q", selected: ["yes"] }], false, undefined, "scheduler:job1"),
		).toBe(true);
		await expect(schedAskPromise).resolves.toEqual([{ id: "q", selected: ["yes"] }]);
		expect(askWaiters.get("browser-1").list()).toHaveLength(1);

		expect(engine.resolveGlobalToolApproval("appr-1", "approve", undefined, undefined, "once", "scheduler:job1")).toBe(
			true,
		);
		await expect(schedApprovalPromise).resolves.toEqual({ decision: "approve" });
		expect(approvalWaiters.get("browser-1").list()).toHaveLength(1);

		expect(
			browserFrames.some(
				(m) => m.type === "question_retracted" && m.id === "q-1" && m.owner === "scheduler:job1" && m.global === true,
			),
		).toBe(true);
		expect(
			browserFrames.some(
				(m) =>
					m.type === "tool_approval_resolved" && m.id === "appr-1" && m.owner === "scheduler:job1" && m.global === true,
			),
		).toBe(true);

		// 无人值守客户端释放时（仍有挂起交互）必须广播清空后的 global_interactions
		const pendingBeforeRelease = askWaiters
			.get("scheduler:job1")
			.askUser([{ id: "q2", question: "Still there?" }], new AbortController().signal, schedConv.id);
		const beforeReleaseCount = browserFrames.length;
		engine.releaseSchedulerClient("job1");
		await expect(pendingBeforeRelease).resolves.toMatchObject({ cancelled: true });
		const afterReleaseSummary = [...browserFrames.slice(beforeReleaseCount)]
			.reverse()
			.find((m) => m.type === "global_interactions") as Extract<ServerMessage, { type: "global_interactions" }>;
		expect(afterReleaseSummary).toEqual({ type: "global_interactions", questions: [], approvals: [] });

		// 清理浏览器自己的挂起项
		askWaiters.get("browser-1").answer("q-1", [], true);
		approvalWaiters.get("browser-1").resolve("appr-1", "deny");
		await browserAskPromise;
		await browserApprovalPromise;
	});
});
