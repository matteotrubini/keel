import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { EngineId, ServerMessage } from "../../server/core/runtime/protocol.js";

describe("deleteProjectSessions", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-del-proj-"));
	});

	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {}
	});

	it("UniversalSession.deleteProjectSessions clears all transcripts for current and other projects", async () => {
		const cwd = join(dir, "current");
		const other = join(dir, "other");
		mkdirSync(cwd);
		mkdirSync(other);
		const store = new UniversalSessionStore(join(dir, "data"), "claude");
		await store.saveConversation(other, {
			id: "other-1",
			title: "Other 1",
			createdAt: 1,
			updatedAt: 1,
			messages: [],
		});
		await store.saveConversation(other, {
			id: "other-2",
			title: "Other 2",
			createdAt: 2,
			updatedAt: 2,
			messages: [],
		});
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "del-client",
			cwd,
			dataDir: join(dir, "data"),
			agentDir: join(dir, "agent"),
			engine: "claude",
			send: (m) => sent.push(m),
			store,
			driver: new MockAgentDriver(cwd),
		});

		try {
			await session.prompt("hello current");
			expect(store.listConversations(cwd).length).toBeGreaterThan(0);

			// 1. 删除非当前项目
			sent.length = 0;
			await session.deleteProjectSessions(other);
			expect(store.listConversations(other)).toEqual([]);
			expect(sent).toContainEqual(expect.objectContaining({ type: "sessions", cwd: other, sessions: [] }));
			expect(session.cwd).toBe(cwd);

			// 2. 删除当前项目
			sent.length = 0;
			await session.deleteProjectSessions(cwd);
			expect(store.listConversations(cwd)).toEqual([]);
			expect(sent).toContainEqual(expect.objectContaining({ type: "sessions", cwd, sessions: [] }));
		} finally {
			session.dispose();
		}
	});

	it("MultiEngineBroker fans out delete_project_sessions to all attached engines", async () => {
		const makeSvc = (engine: EngineId) => {
			const cs = {
				cwd: "/work",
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

		const pi = makeSvc("pi");
		const claude = makeSvc("claude");
		const codex = makeSvc("codex");

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude", "codex"],
			ensureEngine: (engine) =>
				engine === "claude" ? claude.service : engine === "codex" ? codex.service : pi.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		const routed = await broker.routeMessage({ type: "delete_project_sessions", path: "/work" });
		expect(routed.handled).toBe(false);
		expect(routed.targetCs).toBe(pi.cs);
		expect(claude.cs.deleteProjectSessions).toHaveBeenCalledWith("/work");
		expect(codex.cs.deleteProjectSessions).toHaveBeenCalledWith("/work");
	});
});
