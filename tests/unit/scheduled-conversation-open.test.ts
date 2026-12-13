import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";
import { SchedulerStore } from "../../server/scheduler-tasks.js";
import { applySessionRetryEvent } from "../../server/core/runtime/app/session-compaction.js";
import { buildSnapshotState } from "../../server/core/runtime/domains/snapshots/index.js";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import { createFakeSettingsStore } from "../helpers/fake-settings-store.js";

const openTurnSession = vi.fn();
let currentSessionFile = "";

vi.mock("../../server/core/runtime/adapters/sdk/index.js", () => ({
	openTurnSession: (...args: unknown[]) => openTurnSession(...args),
}));

const { CoreEngine } = await import("../../server/core/runtime/app/core-engine.js");
type Engine = InstanceType<typeof CoreEngine>;

let root: string;
let engines: Engine[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sched-open-"));
	currentSessionFile = join(root, "sched-session.jsonl");
	let opened = 0;
	openTurnSession.mockReset();
	openTurnSession.mockImplementation(async () => {
		opened += 1;
		const session = {
			isStreaming: false,
			sessionFile: currentSessionFile,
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
	} as any);
	engines.push(engine);
	return engine;
}

describe("CoreEngine scheduledConversationFile & releaseScheduledConversation", () => {
	it("查出定时任务活会话的转录文件，并在空闲时放手、运行中时拒绝", async () => {
		const engine = createEngine();
		const res = await engine.chatFromScheduler({
			id: "job-1",
			name: "AI 日报",
			cwd: root,
			prompt: "汇报日报",
		});
		expect(res.ok).toBe(true);
		expect(res.conversationId).toBeTruthy();

		const rt = (
			engine as unknown as {
				runtimes: Map<
					string,
					{ registry: { get: (id: string) => { phase: string; meta: { sessionFile?: string } } | undefined } }
				>;
			}
		).runtimes.get("scheduler:job-1")!;
		const conv = rt.registry.get(res.conversationId!)!;
		conv.meta.sessionFile = currentSessionFile;

		expect(engine.scheduledConversationFile("scheduler:job-1", res.conversationId!)).toBe(currentSessionFile);
		expect(engine.findSessionOwner(currentSessionFile)?.clientId).toBe("scheduler:job-1");

		// 正在跑时不能放手，但可以只读旁观实时进度
		const phaseSpy = vi.spyOn(conv as unknown as { phase: string }, "phase", "get").mockReturnValue("running");
		expect(engine.releaseScheduledConversation(currentSessionFile)).toEqual({
			status: "running",
			title: "AI 日报",
			ownerId: "scheduler:job-1",
			conversationId: res.conversationId,
		});
		expect(engine.findSessionOwner(currentSessionFile)?.clientId).toBe("scheduler:job-1");

		const viewerFrames: ServerMessage[] = [];
		const sharedFrames: ServerMessage[] = [];
		await engine.attach("viewer-1", (m) => void viewerFrames.push(m));
		expect(
			engine.openSharedConversation(
				"viewer-1",
				"scheduler:job-1",
				res.conversationId!,
				(m) => void sharedFrames.push(m),
				{
					readOnly: true,
				},
			),
		).toBe(true);
		expect(sharedFrames.at(-1)?.type).toBe("snapshot");
		expect((sharedFrames.at(-1) as { state?: { sharedConversation?: unknown } })?.state?.sharedConversation).toEqual({
			owner: "scheduler:job-1",
			conversationId: res.conversationId,
			readOnly: true,
		});
		expect(engine.sharedConversationTarget("viewer-1")?.ownerClientId).toBe("scheduler:job-1");

		// 观众也是 sink：转发同样过出帧闸（每个 sink 一份基线）——同一份内容连刷两遍只发一次。
		// pi 引擎没有 message_delta 这条快车道（它只产整份内容），所以这里验的是快照转发。
		const owner = engine.get("scheduler:job-1");
		owner?.flushSnapshot();
		const afterFirst = sharedFrames.length;
		owner?.flushSnapshot();
		expect(sharedFrames.length).toBe(afterFirst);
		expect(sharedFrames.every((m) => m.type === "snapshot" || m.type === "snapshot_delta")).toBe(true);

		engine.closeSharedConversation("viewer-1");
		expect(engine.sharedConversationTarget("viewer-1")).toBeUndefined();

		// 跑完空闲后放手，之后不再被 scheduler: 占用
		phaseSpy.mockReturnValue("idle");
		expect(engine.releaseScheduledConversation(currentSessionFile)).toEqual({
			status: "released",
			title: "AI 日报",
		});
		expect(engine.findSessionOwner(currentSessionFile)).toBeUndefined();
		expect(engine.scheduledConversationFile("scheduler:job-1", res.conversationId!)).toBeUndefined();
	});

	it("普通浏览器页面持有时 releaseScheduledConversation 返回 idle 且不误释放", async () => {
		const engine = createEngine();
		const frames: ServerMessage[] = [];
		const cs = await engine.attach("client-a", (msg) => void frames.push(msg));
		const conv = (
			engine as unknown as {
				runtimes: Map<
					string,
					{ registry: { activeConv: () => { id: string; meta: { sessionFile?: string } } | undefined } }
				>;
			}
		).runtimes
			.get("client-a")!
			.registry.activeConv()!;
		expect(conv.id).toBeTruthy();
		conv.meta.sessionFile = currentSessionFile;
		await cs.prompt("hello");

		expect(engine.releaseScheduledConversation(currentSessionFile)).toEqual({ status: "idle" });
		expect(engine.findSessionOwner(currentSessionFile)?.clientId).toBe("client-a");
	});
});

describe("SchedulerStore botId persistence & view", () => {
	it("list() 透传 botId，且切换/清空 botId 时不沿用旧对话绑定", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sched-bot-"));
		const store = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
		try {
			const created = await store.upsert({
				name: "Bot 日报",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
				botId: "bot-1",
				conversationId: "c-old",
				sessionFile: "/tmp/old.jsonl",
			});
			expect(store.list().find((t) => t.id === created.id)?.botId).toBe("bot-1");

			// 保持同一 botId 编辑名称，保留原会话绑定
			await store.upsert({
				id: created.id,
				name: "Bot 日报 v2",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
				botId: "bot-1",
			});
			const afterRename = store.list().find((t) => t.id === created.id)!;
			expect(afterRename.botId).toBe("bot-1");
			expect(afterRename.conversationId).toBe("c-old");

			// 改换或清空 botId 时，清空旧会话绑定
			// 清空 = 显式给 `""`：编辑是 patch 语义，「没给 = 不改」（面板清空 Bot 时就是这么发的）。
			await store.upsert({
				id: created.id,
				name: "Bot 日报 v2",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
				botId: "",
			});
			const afterClear = store.list().find((t) => t.id === created.id)!;
			expect(afterClear.botId).toBeUndefined();
			expect(afterClear.conversationId).toBe("");
			expect(afterClear.sessionFile).toBe("");

			// 省略 botId = 不动它（patch 语义）：编辑没提到的字段不能被静默重置。
			const keep = await store.upsert({
				name: "Bot 保留",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
				botId: "bot-2",
			});
			await store.upsert({
				id: keep.id,
				name: "Bot 保留 v2",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
			});
			expect(store.list().find((t) => t.id === keep.id)?.botId).toBe("bot-2");

			// 编辑未传 enabled / timezone / oneShot 时保留原值
			const custom = await store.upsert({
				name: "暂停的一次性任务",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				timezone: "Asia/Shanghai",
				prompt: "run",
				enabled: false,
				oneShot: true,
			});
			await store.upsert({
				id: custom.id,
				name: "暂停的一次性任务（改名）",
				cwd: dir,
				kind: "cron",
				spec: "0 9 * * *",
				prompt: "run",
			});
			const afterEdit = store.list().find((t) => t.id === custom.id)!;
			expect(afterEdit.enabled).toBe(false);
			expect(afterEdit.timezone).toBe("Asia/Shanghai");
			expect(afterEdit.oneShot).toBe(true);
		} finally {
			store.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("auto_retry_start/end -> SnapshotState.retry", () => {
	it("auto_retry_start 写入 retry 且进入快照，auto_retry_end 后清除", () => {
		const conv = new Conversation({
			id: "c-retry",
			cwd: "/tmp",
			title: "retry",
			clientId: "c1",
			kind: "user",
			createdAt: Date.now(),
		});
		expect(
			applySessionRetryEvent(conv, {
				type: "auto_retry_start",
				attempt: 2,
				maxAttempts: 5,
				delayMs: 4000,
				errorMessage: "magpie API error (400)",
			}),
		).toBe(true);
		// 重复相同事件不重复触发
		expect(
			applySessionRetryEvent(conv, {
				type: "auto_retry_start",
				attempt: 2,
				maxAttempts: 5,
				delayMs: 4000,
				errorMessage: "magpie API error (400)",
			}),
		).toBe(false);

		const snap = buildSnapshotState(
			1,
			{
				clientId: "c1",
				cwd: "/tmp",
				workspaceRoots: [],
				settingsVersion: 0,
				piConfigured: true,
				piAgentInstalled: true,
			},
			{
				conversationId: conv.id,
				sessionId: "s-retry",
				messages: [],
				streamingMessage: null,
				isStreaming: true,
				model: null,
				thinkingLevel: "off",
				availableThinkingLevels: ["off"],
				tools: [],
				steering: [],
				followUp: [],
				retry: conv.retry,
			},
		);
		expect(snap.retry).toEqual({
			attempt: 2,
			maxAttempts: 5,
			delayMs: 4000,
			errorMessage: "magpie API error (400)",
		});

		expect(applySessionRetryEvent(conv, { type: "auto_retry_end", success: false, attempt: 2 })).toBe(true);
		expect(conv.retry).toBeNull();
	});
});

describe("CoreEngine dispatchBackgroundPageCall", () => {
	it("优先转发给在线桌面端/前端客户端，无在线客户端时走 headlessPageCall 兜底", async () => {
		const headlessSpy = vi.fn(async () => ({ ok: true as const, result: { mode: "headless" } }));
		const engine = new CoreEngine(root, {
			version: "test",
			attach: true,
			agentDir: join(root, "agent"),
			stateStore: createFakeSettingsStore(),
			headlessPageCall: headlessSpy,
		} as any);
		engines.push(engine);

		const dispatchBg = (
			engine as unknown as {
				dispatchBackgroundPageCall: (
					req: { op: string },
					sig: { aborted?: boolean },
				) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
			}
		).dispatchBackgroundPageCall.bind(engine);

		// 1. 没有任何在线客户端时，走 headlessPageCall
		const fallbackRes = await dispatchBg({ op: "status" }, {});
		expect(fallbackRes).toEqual({ ok: true, result: { mode: "headless" } });
		expect(headlessSpy).toHaveBeenCalledTimes(1);

		// 2. 有在线客户端且响应 status 探测时，优先转发给在线客户端，不调 headlessPageCall
		const desktopFrames: ServerMessage[] = [];
		await engine.attach("desktop-1", (m) => void desktopFrames.push(m));
		const desktopPromise = dispatchBg({ op: "pages" }, {});
		await new Promise((r) => setTimeout(r, 10));
		const probeReq = desktopFrames.find((m) => m.type === "page_request") as
			{ type: "page_request"; id: string; op: string } | undefined;
		expect(probeReq?.op).toBe("status");
		engine.get("desktop-1")?.resolvePageCall?.(probeReq!.id, true, { connected: true });
		await new Promise((r) => setTimeout(r, 10));
		const pageReq = desktopFrames.filter((m) => m.type === "page_request").at(-1) as
			{ type: "page_request"; id: string; op: string } | undefined;
		expect(pageReq?.op).toBe("pages");
		engine.get("desktop-1")?.resolvePageCall?.(pageReq!.id, true, { pages: [{ url: "https://example.com" }] });
		const desktopRes = await desktopPromise;
		expect(desktopRes).toEqual({ ok: true, result: { pages: [{ url: "https://example.com" }] } });
		expect(headlessSpy).toHaveBeenCalledTimes(1);

		// 3. 在线客户端无法响应（如普通网页未装扩展）时，跳过并回退 headlessPageCall
		const failPromise = dispatchBg({ op: "pages" }, {});
		await new Promise((r) => setTimeout(r, 10));
		const probeReq2 = desktopFrames.filter((m) => m.type === "page_request").at(-1) as
			{ type: "page_request"; id: string } | undefined;
		engine.get("desktop-1")?.resolvePageCall?.(probeReq2!.id, false, undefined, "timeout");
		const failFallback = await failPromise;
		expect(failFallback).toEqual({ ok: true, result: { mode: "headless" } });
		expect(headlessSpy).toHaveBeenCalledTimes(2);
	});

	it("scheduler 客户端即使 attach(() => {}) 占位 socket，routePageCall 也会走后台路由而不发给空函数", async () => {
		const headlessSpy = vi.fn(async () => ({ ok: true as const, result: { mode: "headless" } }));
		const engine = new CoreEngine(root, {
			version: "test",
			attach: true,
			agentDir: join(root, "agent"),
			stateStore: createFakeSettingsStore(),
			headlessPageCall: headlessSpy,
		} as any);
		engines.push(engine);

		await engine.attach("scheduler:bg-1", () => {});
		const rt = (
			engine as unknown as {
				runtimes: Map<
					string,
					{
						registry: { activeConv: () => unknown };
						options: { sessions?: { get: (id: string) => unknown } };
					}
				>;
			}
		).runtimes.get("scheduler:bg-1")!;
		expect(rt).toBeTruthy();

		// 通过组装层生成的 browser_page 工具里的 pageCall 实测：没有在线桌面端时直接走到 headlessPageCall
		const { routePageCall } = await import("../../server/core/runtime/app/host-call-routing.js");
		const { isUnattendedClientId } = await import("../../server/core/runtime/client-id-utils.js");
		const conv = rt.registry.activeConv() as Parameters<typeof routePageCall>[0];
		const routed = routePageCall(conv, {
			findRuntime: (cid) => (engine as unknown as { runtimes: Map<string, any> }).runtimes.get(cid),
			hasClientSocket: (cid) =>
				!isUnattendedClientId(cid) &&
				((engine as unknown as { sockets: Map<string, Set<unknown>> }).sockets.get(cid)?.size ?? 0) > 0,
			fallbackPageCall: (req, sig) =>
				(engine as unknown as { dispatchBackgroundPageCall: (r: any, s: any) => any }).dispatchBackgroundPageCall(
					req,
					sig,
				),
			runtime: () => rt as any,
		});
		const res = await routed({ op: "status", args: {}, timeoutMs: 30000 }, {});
		expect(res).toEqual({ ok: true, result: { mode: "headless" } });
		expect(headlessSpy).toHaveBeenCalledTimes(1);
	});
});
