import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSettingsStore } from "../helpers/fake-settings-store.js";

/**
 * 无头执行**绝不**续最近一份会话（串台根因）。
 *
 * 症状：定时任务的报告跑进了同项目里用户最近那条对话（甚至把它改名）。
 * 根因不在投递策略，而在 pi 的「连接期续最近一份转录」：`attach("scheduler:<taskId>")`
 * 被当成普通页面连接处理，`openLeadingConversation()` 把该项目最近一份转录开成活动对话，
 * `setCwd(task.cwd)` 又会按 `openRecentSessionOnProjectSwitch`（缺省 true）恢复项目最近会话；
 * 随后 `chatFromScheduler` 取 `activeConv()` 直接 prompt —— 于是写进了别人的对话。
 *
 * 边界：「续最近一份」是给人的（重连别丢历史），无头持有者（scheduler/canvas/plugin/device-task）
 * 一律不续；它们只拿空白对话，要哪条会话由调用方显式指定。
 */

const openTurnSession = vi.fn();

vi.mock("../../server/core/runtime/adapters/sdk/index.js", () => ({
	openTurnSession: (...args: unknown[]) => openTurnSession(...args),
}));

const { CoreEngine } = await import("../../server/core/runtime/app/core-engine.js");
type Engine = InstanceType<typeof CoreEngine>;

let root: string;
let engines: Engine[] = [];

/** 一份能通过 `readCwdFromSessionHeader` 的最小转录（只需要首行带 cwd）。 */
function plantTranscript(dir: string, name: string, cwd: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: 4, id: name, timestamp: new Date().toISOString(), cwd })}\n`,
		"utf8",
	);
	return file;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sched-crosstalk-"));
	openTurnSession.mockReset();
	let opened = 0;
	openTurnSession.mockImplementation(async (input?: { sessionFile?: string }) => {
		// 已有转录就沿用（恢复），没有就新建一份 —— 与 SDK 同口径；文件真实存在，方便测「还在不在」。
		const sessionFile = input?.sessionFile ?? join(root, "runs", `run-${++opened}.jsonl`);
		mkdirSync(dirname(sessionFile), { recursive: true });
		if (!existsSync(sessionFile)) writeFileSync(sessionFile, "", "utf8");
		const session = {
			isStreaming: false,
			sessionFile,
			messages: [] as unknown[],
			model: { provider: "anthropic", id: "claude" },
			sendUserMessage: vi.fn(async () => {}),
			subscribe: () => () => {},
			dispose: () => {},
		};
		// `OpenedSession` 的 `sessionFile` 是顶层字段：注册表据此把转录地址写回对话（`setSessionFile`）。
		return { session, sessionId: "s1", sessionFile, dispose: () => {} };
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
	} as any);
	engines.push(engine);
	return engine;
}

function schedulerRuntime(engine: Engine, taskId: string) {
	return (
		engine as unknown as {
			runtimes: Map<
				string,
				{ registry: { list: () => { id: string; meta: { cwd?: string; sessionFile?: string } }[] } }
			>;
		}
	).runtimes.get(`scheduler:${taskId}`)!;
}

describe("定时任务无头执行不串台", () => {
	it("连接期不续「最近一份转录」：报告不会写进同项目里别人的对话", async () => {
		// 真实布局：连接期扫的是 SDK 的项目会话目录（`SessionManager.create(cwd).getSessionDir()`），
		// 不是项目目录本身。种在项目根下等于没种——测不到 `openLeadingConversation` 那条路。
		const { sessionDirOfBase } = await import("../../server/core/runtime/adapters/sdk/session-persist.js");
		const victim = plantTranscript(sessionDirOfBase(root), "victim.jsonl", root);
		const engine = createEngine();

		const res = await engine.chatFromScheduler({ id: "job-1", name: "AI 日报", cwd: root, prompt: "汇报日报" });
		expect(res.ok).toBe(true);

		const convs = schedulerRuntime(engine, "job-1").registry.list();
		expect(convs.some((c) => c.meta.sessionFile === victim)).toBe(false);
		// 报告落在自己新开的那条里，而不是别人的转录上。
		expect(convs.some((c) => c.id === res.conversationId)).toBe(true);
	});

	it("切到任务 cwd 时不恢复该项目最近会话：仍然用自己的对话", async () => {
		const other = join(root, "other-project");
		mkdirSync(other, { recursive: true });
		const victim = plantTranscript(other, "other-victim.jsonl", other);
		const engine = createEngine();

		const res = await engine.chatFromScheduler({ id: "job-2", name: "巡检", cwd: other, prompt: "检查构建" });
		expect(res.ok, res.error).toBe(true);

		const convs = schedulerRuntime(engine, "job-2").registry.list();
		expect(convs.some((c) => c.meta.sessionFile === victim)).toBe(false);
	});

	it("任务有自己的对话：id 全局唯一且稳定，第二次运行仍落在同一条", async () => {
		const engine = createEngine();
		const first = await engine.chatFromScheduler({ id: "job-4", name: "日报", cwd: root, prompt: "汇报" });
		expect(first.ok).toBe(true);
		expect(first.conversationId).toBe("sched-job-4");
		expect(first.sessionFile).toBeTruthy();

		const second = await engine.chatFromScheduler({ id: "job-4", name: "日报", cwd: root, prompt: "再汇报" });
		expect(second.ok).toBe(true);
		expect(second.conversationId).toBe("sched-job-4");
		// 有就用：运行时里只有这一条，不重复新建。
		const owned = schedulerRuntime(engine, "job-4")
			.registry.list()
			.filter((c) => c.id === "sched-job-4");
		expect(owned).toHaveLength(1);
	});

	it("每次新建对话：两次运行是两条不同的正常对话", async () => {
		const engine = createEngine();
		const first = await engine.chatFromScheduler({
			id: "job-5",
			name: "日报",
			cwd: root,
			prompt: "汇报",
			newConversation: true,
		});
		const second = await engine.chatFromScheduler({
			id: "job-5",
			name: "日报",
			cwd: root,
			prompt: "再汇报",
			newConversation: true,
		});
		expect(first.ok, first.error).toBe(true);
		expect(second.ok, second.error).toBe(true);
		expect(first.conversationId).not.toBe(second.conversationId);
		expect(first.conversationId?.startsWith("sched-job-5-")).toBe(true);
		expect(second.conversationId?.startsWith("sched-job-5-")).toBe(true);
	});

	it("万一活动对话落在别的项目：fail-closed，不在那条对话里跑", async () => {
		const { chatFromScheduler } = await import("../../server/core/runtime/app/engine-coordination.js");
		const prompt = vi.fn(async () => {});
		const foreign = { id: "c-9", meta: { cwd: join(root, "elsewhere"), sessionFile: join(root, "elsewhere.jsonl") } };
		const own = { id: "sched-job-3", meta: { cwd: root, sessionFile: undefined } };
		const runtime = {
			registry: { get: () => undefined, activeConv: () => foreign, activate: vi.fn() },
			openBackgroundConversation: () => own,
		};
		const res = await chatFromScheduler(
			{
				isQuiesced: () => false,
				attach: async () => ({ cwd: root, prompt, setCwd: vi.fn(async () => {}) }) as any,
				runtimes: new Map([["scheduler:job-3", runtime]]) as any,
			},
			{ id: "job-3", name: "越界", cwd: root, prompt: "汇报" },
		);
		expect(res.ok).toBe(false);
		expect(res.error).toContain("不在目标项目");
		expect(prompt).not.toHaveBeenCalled();
	});
});
