import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { bootstrapUnifiedSessionIndex } from "../../server/unified-sessions-bootstrap.js";
import { buildEngineHandoffPrompt } from "../../server/engine-handoff.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { EngineId, ServerMessage } from "../../server/core/runtime/protocol.js";

describe("UnifiedSessionIndex", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-unified-idx-"));
	});

	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {}
	});

	it("persists cross-engine sessions, resolves owners, and supports unified rename/pin/delete", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/a", [
			{
				path: "/pi/1.jsonl",
				sessionId: "pi-1",
				cwd: "/proj/a",
				firstMessage: "hi pi",
				modified: 100,
				messageCount: 2,
				pinned: false,
			},
		]);
		idx.syncEngineSessions("claude", "/proj/a", [
			{
				path: "cl-1",
				sessionId: "cl-1",
				cwd: "/proj/a",
				firstMessage: "hi claude",
				modified: 200,
				messageCount: 4,
				pinned: true,
			},
		]);
		idx.syncEngineSessions("codex", "/proj/b", [
			{
				path: "/codex/1.json",
				sessionId: "cx-1",
				cwd: "/proj/b",
				firstMessage: "hi codex",
				modified: 300,
				messageCount: 3,
			},
		]);

		const listA = idx.listSessions("/proj/a");
		expect(listA.sessions.map((s) => s.sessionId)).toEqual(["cl-1", "pi-1"]);
		expect(idx.resolveEngine("cl-1")).toBe("claude");
		expect(idx.resolveEngine("/pi/1.jsonl")).toBe("pi");
		expect(idx.getKnownEnginesForProject("/proj/a").sort()).toEqual(["claude", "pi"]);

		expect(idx.renameSession("cl-1", "Renamed Claude", "claude")).toBe(true);
		expect(idx.pinSession("/pi/1.jsonl", true, "pi")).toBe(true);
		await idx.flush();

		// 重载验证持久化
		const reloaded = new UnifiedSessionIndex(dir);
		const reloadedA = reloaded.listSessions("/proj/a");
		expect(reloadedA.sessions.find((s) => s.sessionId === "cl-1")?.name).toBe("Renamed Claude");
		expect(reloadedA.sessions.find((s) => s.sessionId === "pi-1")?.pinned).toBe(true);

		// 批量清理项目 /proj/a（保留 /proj/b）
		const removed = reloaded.removeProjectSessions("/proj/a");
		expect(removed.removed).toBe(2);
		expect(reloaded.listSessions("/proj/a").sessions).toEqual([]);
		expect(reloaded.listSessions("/proj/b").sessions).toHaveLength(1);
	});

	it("分页帧不得删索引：`complete: false` 只能 upsert", async () => {
		// 25 条先以**全集合**建立索引，然后项目被展开时服务端只发回前 20 条（`hasMore: true`）：
		// 拿这一页当全集会把后 5 条从持久化索引里永久删掉（重启后预热缓存 / 跨引擎搜索都少行）。
		const idx = new UnifiedSessionIndex(dir);
		const rows = Array.from({ length: 25 }, (_, i) => ({
			path: `/pi/${i}.jsonl`,
			sessionId: `pi-${i}`,
			cwd: "/proj/page",
			firstMessage: `msg ${i}`,
			modified: i,
			messageCount: 1,
		}));
		idx.syncEngineSessions("pi", "/proj/page", rows);
		expect(idx.listSessions("/proj/page").sessions).toHaveLength(25);

		idx.syncEngineSessions("pi", "/proj/page", rows.slice(0, 20), { complete: false });
		expect(idx.listSessions("/proj/page").sessions).toHaveLength(25);

		// 真·全集（没有 hasMore）才能删：这一帧没出现的条目失效。
		idx.syncEngineSessions("pi", "/proj/page", rows.slice(0, 3));
		expect(idx.listSessions("/proj/page").sessions).toHaveLength(3);
	});

	it("routes delete_session / rename_session via UnifiedSessionIndex even before background attach", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("claude", "/work", [
			{
				path: "cl-remote-1",
				sessionId: "cl-remote-1",
				cwd: "/work",
				firstMessage: "hi",
				modified: 123,
				messageCount: 1,
			},
		]);

		const makeSvc = () => {
			const cs = {
				cwd: "/work",
				deleteSession: vi.fn().mockResolvedValue(undefined),
				renameSession: vi.fn().mockResolvedValue(undefined),
				deleteProjectSessions: vi.fn().mockResolvedValue(undefined),
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc();
		const claude = makeSvc();
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		const routedRename = await broker.routeMessage({ type: "rename_session", path: "cl-remote-1", name: "New Title" });
		expect(routedRename.targetCs).toBe(claude.cs);
		expect(idx.listSessions("/work").sessions[0]?.name).toBe("New Title");

		const routedDelete = await broker.routeMessage({ type: "delete_session", path: "cl-remote-1" });
		expect(routedDelete.targetCs).toBe(claude.cs);
		expect(idx.listSessions("/work").sessions).toEqual([]);
	});

	it("aggregates cross-engine search_sessions and warm-serves list_sessions from UnifiedSessionIndex", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/x", [
			{
				path: "/pi/x1.jsonl",
				sessionId: "x1",
				cwd: "/proj/x",
				displayName: "Deploy Pipeline",
				firstMessage: "setup deploy",
				modified: 100,
				messageCount: 3,
			},
		]);
		idx.syncEngineSessions("codex", "/proj/y", [
			{
				path: "/codex/y1.json",
				sessionId: "y1",
				cwd: "/proj/y",
				displayName: "Deploy Notes",
				firstMessage: "codex deploy",
				modified: 200,
				messageCount: 2,
			},
		]);

		expect(
			idx
				.getKnownProjects()
				.map((p) => p.path)
				.sort(),
		).toEqual(["/proj/x", "/proj/y"]);
		expect(idx.searchSessions("deploy").map((r) => r.sessionId)).toEqual(["y1", "x1"]);

		const makeSvc = (engine: EngineId) => {
			let sink: ((m: ServerMessage) => void) | undefined;
			const cs = {
				cwd: "/proj/x",
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
				searchSessions: vi.fn(async (_q: string, reqId: number) => {
					sink?.({
						type: "session_search_results",
						reqId,
						query: "deploy",
						ok: true,
						results:
							engine === "pi"
								? [
										{
											path: "/pi/x1.jsonl",
											sessionId: "x1",
											cwd: "/proj/x",
											firstMessage: "setup deploy",
											modified: 100,
											messageCount: 3,
											anchors: [{ role: "user", timestamp: 100 }],
										},
									]
								: [
										{
											path: "cl-x2",
											sessionId: "cl-x2",
											cwd: "/proj/x",
											firstMessage: "claude deploy",
											modified: 300,
											messageCount: 5,
											anchors: [{ role: "assistant", timestamp: 300 }],
										},
									],
					});
				}),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async (_cid: string, send: (m: ServerMessage) => void) => {
					sink = send;
					return cs;
				}),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc("pi");
		const claude = makeSvc("claude");
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: (m) => void sent.push(m),
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		await broker.attachInitial();
		await vi.waitFor(() => expect(claude.service.attach).toHaveBeenCalled());

		await broker.routeMessage({ type: "list_sessions", path: "/proj/x" });
		// 索引只当预热缓存发（`partial: true`）：它只覆盖「跑过的引擎」，答案只认真扫描出来的那一帧（#1132）。
		expect(sent).toContainEqual(
			expect.objectContaining({
				type: "sessions",
				cwd: "/proj/x",
				partial: true,
				sessions: expect.arrayContaining([expect.objectContaining({ sessionId: "x1", engine: "pi" })]),
			}),
		);
		expect(sent.filter((m) => m.type === "sessions" && m.cwd === "/proj/x" && !("partial" in m))).toEqual([]);

		await broker.routeMessage({ type: "search_sessions", reqId: 7, query: "deploy" });
		const searchFrame = sent.find(
			(m): m is Extract<ServerMessage, { type: "session_search_results" }> =>
				m.type === "session_search_results" && m.reqId === 7,
		);
		expect(searchFrame).toBeDefined();
		expect(searchFrame!.results.map((r) => r.sessionId)).toEqual(["cl-x2", "y1", "x1"]);
		expect(searchFrame!.results.find((r) => r.sessionId === "x1")?.anchors).toHaveLength(1);
	});

	it("bootstraps existing universal histories asynchronously without overwriting live entries", async () => {
		const dataDir = join(dir, "data");
		const uDir = join(dataDir, "universal-sessions", "claude", "hash1");
		mkdirSync(uDir, { recursive: true });

		writeFileSync(
			join(uDir, "cl-old-1.json"),
			JSON.stringify({
				id: "cl-old-1",
				engine: "claude",
				cwd: "/legacy/proj",
				title: "Legacy Claude",
				createdAt: 100,
				updatedAt: 200,
				messages: [{ role: "user", content: [{ type: "text", text: "legacy question" }] }],
			}),
		);

		const idx = new UnifiedSessionIndex(dataDir);
		await bootstrapUnifiedSessionIndex(idx, { dataDir });

		const listed = idx.listSessions("/legacy/proj").sessions;
		expect(listed.map((s) => s.sessionId).sort()).toEqual(["cl-old-1"]);
		expect(idx.resolveEngine("cl-old-1")).toBe("claude");
	});

	it("builds cross-engine handoff context and injects it once into the next prompt", async () => {
		const handoffText = buildEngineHandoffPrompt(
			[
				{ id: "1", role: "user", content: [{ type: "text", text: "Help me refactor auth" }], timestamp: 1 },
				{ id: "2", role: "assistant", content: [{ type: "text", text: "Sure, let's check token.ts" }], timestamp: 2 },
			],
			"pi",
		);
		expect(handoffText).toContain("[Cross-engine handoff from pi]");
		expect(handoffText).toContain("Help me refactor auth");

		const makeSvc = (engine: EngineId) => {
			const cs = {
				cwd: "/proj/handoff",
				activeConversationId: () => `${engine}-c1`,
				getMessagesOfConversation: () =>
					engine === "pi"
						? [{ id: "1", role: "user", content: [{ type: "text", text: "Context from Pi" }], timestamp: 1 }]
						: [],
				setCwd: vi.fn().mockResolvedValue(undefined),
				newChat: vi.fn().mockResolvedValue(true),
				setEngineActive: vi.fn(),
				pushSettings: vi.fn(),
				listModels: vi.fn().mockResolvedValue(undefined),
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc("pi");
		const claude = makeSvc("claude");
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: (m) => void sent.push(m),
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		await broker.switchActiveEngine("claude", { handoff: true });
		expect(claude.cs.newChat).toHaveBeenCalled();

		const firstPrompt = await broker.routeMessage({ type: "prompt", text: "Continue here" });
		expect(firstPrompt.rewrittenMsg).toBeDefined();
		expect((firstPrompt.rewrittenMsg as { text: string }).text).toContain("Context from Pi");
		expect((firstPrompt.rewrittenMsg as { text: string }).text).toContain("Continue here");

		// 第二次 prompt 不再重复注入
		const secondPrompt = await broker.routeMessage({ type: "prompt", text: "Next question" });
		expect(secondPrompt.rewrittenMsg).toBeUndefined();
	});

	it("tracks unread state independently in UnifiedSessionIndex and supports force stop-and-delete", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/u", [
			{
				path: "/pi/u1.jsonl",
				sessionId: "u1",
				cwd: "/proj/u",
				firstMessage: "bg task",
				modified: 100,
				messageCount: 2,
			},
		]);

		// 后台会话运行 -> 结束，自动标未读
		idx.syncEngineConversations(
			"pi",
			[
				{ id: "c-active", title: "Active", cwd: "/proj/u", messageCount: 1, isStreaming: false, isSubagent: false },
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 2,
					isStreaming: true,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBeUndefined();

		idx.syncEngineConversations(
			"pi",
			[
				{ id: "c-active", title: "Active", cwd: "/proj/u", messageCount: 1, isStreaming: false, isSubagent: false },
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: false,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBe(true);

		// 激活该会话后，自动清除未读
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: false,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-bg",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBeUndefined();

		// 若再次在运行中，force: true 会先 dismissConversation(id, true, true) 再 deleteSession
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: true,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);

		const piCs = {
			cwd: "/proj/u",
			dismissConversation: vi.fn().mockResolvedValue(undefined),
			deleteSession: vi.fn().mockResolvedValue(undefined),
		} as unknown as DispatchSession;
		const piSvc = {
			attach: vi.fn(async () => piCs),
			detach: vi.fn(),
		} as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi"],
			ensureEngine: () => piSvc,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});
		await broker.attachInitial();

		await broker.routeMessage({ type: "delete_session", path: "/pi/u1.jsonl", force: true });
		expect(piCs.dismissConversation).toHaveBeenCalledWith("c-bg", true, true);
		expect(piCs.deleteSession).toHaveBeenCalledWith("/pi/u1.jsonl");
		expect(idx.listSessions("/proj/u").sessions).toEqual([]);
	});
});
