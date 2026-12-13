import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DispatchSession, EngineService } from "../../server/core/runtime/engine-service.js";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { createOptimisticQueueTracker } from "../../web/src/optimistic-queue.js";
import { reducer } from "../../web/src/state/chat/reducer";
import { pruneLiveOutputs, pruneToolStatuses } from "../../web/src/state/chat/reducer/helpers";
import type { ChatState } from "../../web/src/state/chat/types";
import type { UiState } from "../../web/src/types";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
	return {
		conversationId: "conv-1",
		sessionId: "sess-1",
		sessionFile: "/tmp/sess-1.jsonl",
		cwd: "/tmp",
		isStreaming: false,
		streamingMessage: null,
		messages: [],
		queue: { steering: [], followUp: [] },
		model: null,
		thinkingLevel: "off",
		pendingApproval: null,
		pendingQuestion: null,
		compaction: null,
		retry: null,
		rev: 1,
		...overrides,
	} as UiState;
}

describe("conversation bugfix regressions", () => {
	let tempDir: string | null = null;
	afterEach(() => {
		if (tempDir) {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {}
			tempDir = null;
		}
	});

	it("routes prompt, set_cwd, and rename_project to pi when cliOverlayActive is true", async () => {
		const piCs = { cwd: "/tmp", newChat: vi.fn(), setEngineActive: vi.fn() } as unknown as DispatchSession;
		const codexCs = { cwd: "/tmp", newChat: vi.fn(), setEngineActive: vi.fn() } as unknown as DispatchSession;
		const makeSvc = (cs: DispatchSession) =>
			({
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			}) as unknown as EngineService;
		const piService = makeSvc(piCs);
		const codexService = makeSvc(codexCs);

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "codex",
			allEngines: ["pi", "codex"],
			ensureEngine: (engine) => (engine === "pi" ? piService : codexService),
			probeEngine: async () => ({ installed: true }),
			send: vi.fn(),
			sendShared: vi.fn(),
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		const cliRes = await broker.routeMessage({
			type: "new_cli_chat",
			config: { command: "claude" } as any,
		});
		expect(cliRes.targetCs).toBe(piCs);

		const promptRes = await broker.routeMessage({ type: "prompt", text: "hello" });
		expect(promptRes.targetCs).toBe(piCs);

		const cwdRes = await broker.routeMessage({ type: "set_cwd", path: "/tmp/other" });
		expect(cwdRes.targetCs).toBe(piCs);

		const renameRes = await broker.routeMessage({ type: "rename_project", path: "/tmp", name: "renamed" });
		expect(renameRes.targetCs).toBe(piCs);
	});

	it("marks background engine active conversation unread when it finishes streaming", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-conv-bugfix-"));
		const index = new UnifiedSessionIndex(tempDir);
		index.syncEngineSessions("codex", "/tmp", [
			{
				path: "/tmp/codex-1.jsonl",
				sessionId: "codex-sess-1",
				cwd: "/tmp",
				firstMessage: "Codex Task",
				modified: 1,
				messageCount: 1,
			},
		]);

		index.syncEngineConversations(
			"codex",
			[
				{
					id: "codex-conv-1",
					title: "Codex Task",
					cwd: "/tmp",
					sessionId: "codex-sess-1",
					sessionFile: "/tmp/codex-1.jsonl",
					isStreaming: true,
					messageCount: 1,
					isSubagent: false,
				},
			],
			"codex-conv-1",
			false,
		);

		index.syncEngineConversations(
			"codex",
			[
				{
					id: "codex-conv-1",
					title: "Codex Task",
					cwd: "/tmp",
					sessionId: "codex-sess-1",
					sessionFile: "/tmp/codex-1.jsonl",
					isStreaming: false,
					messageCount: 2,
					isSubagent: false,
				},
			],
			"codex-conv-1",
			false,
		);

		const list = index.listSessions("/tmp");
		expect(list.sessions[0]?.unread).toBe(true);
	});

	it("rolls back optimistic echo-* messages on error notice even when adds is empty", () => {
		const tracker = createOptimisticQueueTracker();
		tracker.echoes.push({
			messageId: "echo-1",
			conversationId: "conv-1",
			rawText: "hello",
			baselineUserMsgMatches: 0,
			createdAt: Date.now(),
		});
		const state = {
			status: "open",
			ready: true,
			state: makeUiState({
				messages: [{ id: "echo-1", role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } as any],
			}),
			activeConversationId: "conv-1",
			reaskConversationId: null,
			notices: [],
			liveOutputs: new Map(),
			toolStatuses: new Map(),
			sessions: [],
			conversations: [],
			transition: null,
			optimisticQueue: tracker,
		} as unknown as ChatState;

		const next = reducer(state, {
			type: "notice",
			notice: { id: 1, level: "error", text: "failed" },
		});

		expect(next.state?.messages).toHaveLength(0);
		expect(next.optimisticQueue.echoes).toHaveLength(0);
	});

	it("does not mutate previous Map in-place in pruneLiveOutputs and pruneToolStatuses", () => {
		const ui = makeUiState({
			messages: [{ id: "m1", role: "toolResult", toolCallId: "tc-1", content: [], timestamp: 1 } as any],
		});
		const live = new Map([["tc-1", { toolName: "bash", text: "out" }]]);
		const statuses = new Map([["tc-1", { toolCallId: "tc-1", toolName: "bash", status: "running" } as any]]);

		const nextLive = pruneLiveOutputs(live, ui);
		const nextStatuses = pruneToolStatuses(statuses, ui);

		expect(live.has("tc-1")).toBe(true);
		expect(nextLive.has("tc-1")).toBe(false);
		expect(statuses.has("tc-1")).toBe(true);
		expect(nextStatuses.has("tc-1")).toBe(false);
	});

	it("serializes MultiEngineBroker routeMessage so prompt after cross-engine new_chat routes to the new engine", async () => {
		const piCs = { cwd: "/tmp", setEngineActive: vi.fn() } as unknown as DispatchSession;
		const codexCs = { cwd: "/tmp", setEngineActive: vi.fn() } as unknown as DispatchSession;
		let resolveCodexAttach!: (cs: DispatchSession) => void;
		const codexAttachPromise = new Promise<DispatchSession>((resolve) => {
			resolveCodexAttach = resolve;
		});
		const piService = {
			attach: vi.fn(async () => piCs),
			detach: vi.fn(),
		} as unknown as EngineService;
		const codexService = {
			attach: vi.fn(() => codexAttachPromise),
			detach: vi.fn(),
		} as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "codex"],
			ensureEngine: (engine) => (engine === "pi" ? piService : codexService),
			probeEngine: async () => ({ installed: true }),
			send: vi.fn(),
			sendShared: vi.fn(),
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		const newChatPromise = broker.routeMessage({ type: "new_chat", engine: "codex" });
		const promptPromise = broker.routeMessage({ type: "prompt", text: "after switch" });

		await Promise.resolve();
		resolveCodexAttach(codexCs);

		const [newChatRes, promptRes] = await Promise.all([newChatPromise, promptPromise]);
		expect(newChatRes.targetCs).toBe(codexCs);
		expect(promptRes.targetCs).toBe(codexCs);
	});

	it("syncs rename_project and remove_project across attached engines and keeps background sessions frames", async () => {
		const sent: ServerMessage[] = [];
		const sinks = new Map<string, (msg: ServerMessage) => void>();
		const piCs = {
			cwd: "/work",
			renameProject: vi.fn(async (path: string, name: string) => {
				sinks.get("pi")?.({ type: "projects", projects: [{ path, name, lastUsed: 10 }] });
			}),
			removeProject: vi.fn(async () => {
				sinks.get("pi")?.({ type: "projects", projects: [] });
			}),
			pushProjects: vi.fn(),
			refreshSessions: vi.fn(),
		} as unknown as DispatchSession;
		const codexCs = {
			cwd: "/work",
			renameProject: vi.fn(async (path: string, name: string) => {
				sinks.get("codex")?.({ type: "projects", projects: [{ path, name, lastUsed: 20 }] });
			}),
			removeProject: vi.fn(async () => {
				sinks.get("codex")?.({ type: "projects", projects: [] });
			}),
			pushProjects: vi.fn(),
			refreshSessions: vi.fn(),
		} as unknown as DispatchSession;

		const makeSvc = (engine: "pi" | "codex", cs: DispatchSession) =>
			({
				attach: vi.fn(async (_cid: string, sink: (msg: ServerMessage) => void) => {
					sinks.set(engine, sink);
					return cs;
				}),
				detach: vi.fn(),
			}) as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "codex"],
			ensureEngine: (engine) => (engine === "pi" ? makeSvc("pi", piCs) : makeSvc("codex", codexCs)),
			probeEngine: async () => ({ installed: true }),
			send: (m) => {
				sent.push(m);
			},
			sendShared: vi.fn(),
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		await broker.ensureAttached("codex");
		sinks.get("pi")?.({ type: "projects", projects: [{ path: "/work", name: "OldName", lastUsed: 10 }] });
		sinks.get("codex")?.({ type: "projects", projects: [{ path: "/work", name: "OldName", lastUsed: 20 }] });

		await broker.switchActiveEngine("codex", { skipSnapshot: true });
		sent.length = 0;

		await broker.routeMessage({ type: "rename_project", path: "/work", name: "NewName" });
		await codexCs.renameProject?.("/work", "NewName");
		const projectMsgs = sent.filter((m): m is Extract<ServerMessage, { type: "projects" }> => m.type === "projects");
		expect(projectMsgs.at(-1)?.projects[0]?.name).toBe("NewName");
		expect(piCs.renameProject).toHaveBeenCalledWith("/work", "NewName");

		sent.length = 0;
		sinks.get("pi")?.({
			type: "sessions",
			cwd: "/other",
			sessions: [{ path: "/other/s1.jsonl", sessionId: "s1", modified: 1, messageCount: 1, firstMessage: "hi" }],
		});
		const sessionMsgs = sent.filter((m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions");
		expect(sessionMsgs.some((m) => m.cwd === "/other" && m.sessions.length === 1)).toBe(true);

		sent.length = 0;
		await broker.routeMessage({ type: "remove_project", path: "/work" });
		await codexCs.removeProject("/work");
		const afterRemove = sent.filter((m): m is Extract<ServerMessage, { type: "projects" }> => m.type === "projects");
		expect(afterRemove.at(-1)?.projects).toEqual([]);
	});

	it("preserves cliOverlayActive when cross-engine new_chat fails because target engine is not installed", async () => {
		const piCs = { cwd: "/tmp", setEngineActive: vi.fn() } as unknown as DispatchSession;
		const codexCs = { cwd: "/tmp", setEngineActive: vi.fn() } as unknown as DispatchSession;
		const makeSvc = (cs: DispatchSession) =>
			({
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			}) as unknown as EngineService;
		const piSvc = makeSvc(piCs);
		const codexSvc = makeSvc(codexCs);

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "codex",
			allEngines: ["pi", "codex", "claude"],
			ensureEngine: (engine) => (engine === "pi" ? piSvc : codexSvc),
			probeEngine: async (engine) => ({ installed: engine !== "claude" }),
			send: vi.fn(),
			sendShared: vi.fn(),
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		await broker.routeMessage({ type: "new_cli_chat", config: { command: "claude" } as any });

		const failedNewChat = await broker.routeMessage({ type: "new_chat", engine: "claude" });
		expect(failedNewChat.handled).toBe(true);

		const promptAfterFail = await broker.routeMessage({ type: "prompt", text: "still in cli" });
		expect(promptAfterFail.targetCs).toBe(piCs);
	});

	it("records sessionEngineMap from search_sessions results so switching a search hit routes to its engine", async () => {
		const piCs = { cwd: "/tmp", setEngineActive: vi.fn() } as unknown as DispatchSession;
		const codexCs = {
			cwd: "/tmp",
			setEngineActive: vi.fn(),
			searchSessions: vi.fn(async () => {}),
			pushSettings: vi.fn(),
			pushDefaultModel: vi.fn(),
			listModels: vi.fn(async () => {}),
		} as unknown as DispatchSession;
		const sinks = new Map<string, (msg: ServerMessage) => void>();
		const makeSvc = (engine: "pi" | "codex", cs: DispatchSession) =>
			({
				attach: vi.fn(async (_cid: string, sink: (msg: ServerMessage) => void) => {
					sinks.set(engine, sink);
					return cs;
				}),
				detach: vi.fn(),
			}) as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "codex"],
			ensureEngine: (engine) => (engine === "pi" ? makeSvc("pi", piCs) : makeSvc("codex", codexCs)),
			probeEngine: async () => ({ installed: true }),
			send: vi.fn(),
			sendShared: vi.fn(),
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		await broker.ensureAttached("codex");
		await broker.routeMessage({ type: "search_sessions", reqId: 9, query: "needle" });
		sinks.get("codex")?.({
			type: "session_search_results",
			reqId: 9,
			query: "needle",
			ok: true,
			results: [
				{
					path: "/codex/sess-9/session.jsonl",
					sessionId: "sess-9",
					modified: 100,
					messageCount: 2,
					firstMessage: "needle",
					anchors: [],
				},
			],
		});

		const routed = await broker.routeMessage({ type: "switch_session", path: "/codex/sess-9/session.jsonl" });
		expect(routed.targetCs).toBe(codexCs);
	});
});
