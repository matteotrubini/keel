import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";

describe("通用 Agent 底座会话统计与底栏指标适配", () => {
	let testAgentDir: string;
	let testDataDir: string;
	let store: UniversalSessionStore;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-bottombar-test-agent-"));
		testDataDir = mkdtempSync(join(tmpdir(), "pi-bottombar-test-data-"));
		store = new UniversalSessionStore(testDataDir);
	});

	afterEach(() => {
		try {
			rmSync(testAgentDir, { recursive: true, force: true });
			rmSync(testDataDir, { recursive: true, force: true });
		} catch {}
	});

	it("底座初始会话具备标准的 stats 结构（零值与空上下文，展示占位符 — 而非错误数值）", () => {
		const emitted: ServerMessage[] = [];
		const mockDriver = {
			id: "mock",
			name: "Mock Driver",
			createSession: async () => "sess-1",
			resumeSession: async () => {},
			getActiveSessionId: () => "sess-1",
			sendPrompt: async () => {},
			abort: async () => {},
			dispose: () => {},
		} as any;

		const session = new UniversalSession({
			clientId: "stats-init-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver: mockDriver,
		});

		session.flushSnapshot(true);
		const snapshots = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		const state: UiState = snapshots[snapshots.length - 1].state;

		expect(state.stats).toBeDefined();
		expect(state.stats.totalMessages).toBe(0);
		expect(state.stats.tokens).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
		expect(state.stats.cost).toBe(0);
		expect(state.stats.contextUsage).toEqual({
			tokens: null,
			contextWindow: 0,
			contextWindowSource: "unknown",
			percent: null,
		});

		session.dispose();
	});

	it("底座在执行多轮对话后，累加 Token、累计成本，并动态更新上下文环占用", async () => {
		writeFileSync(
			join(testAgentDir, "models.json"),
			JSON.stringify({
				providers: {
					anthropic: {
						models: [
							{ id: "default", contextWindow: 200_000 },
							{ id: "claude-3-7-sonnet-20250219", contextWindow: 200_000 },
						],
					},
				},
			}),
			"utf8",
		);
		const emitted: ServerMessage[] = [];
		let capturedSink: any = null;
		const mockDriver = {
			id: "mock",
			name: "Mock Driver",
			createSession: async () => "sess-1",
			resumeSession: async () => {},
			getActiveSessionId: () => "sess-1",
			sendPrompt: async (_prompt: string, _attach: any, sink: any) => {
				capturedSink = sink;
				sink.onTextDelta("回答");
			},
			abort: async () => {},
			dispose: () => {},
		} as any;

		const session = new UniversalSession({
			clientId: "multi-turn-stats-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver: mockDriver,
		});

		await session.prompt("第一问");
		capturedSink.onTurnComplete({
			usage: {
				inputTokens: 1000,
				outputTokens: 200,
				cacheReadTokens: 500,
				cacheWriteTokens: 100,
				costUSD: 0.05,
			},
			costUSD: 0.05,
			model: "claude-3-7-sonnet-20250219",
		});

		session.flushSnapshot(true);
		let snapshots = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		let state = snapshots[snapshots.length - 1].state;

		expect(state.stats.totalMessages).toBe(2);
		expect(state.stats.tokens.input).toBe(1000);
		expect(state.stats.tokens.output).toBe(200);
		expect(state.stats.tokens.cacheRead).toBe(500);
		expect(state.stats.tokens.cacheWrite).toBe(100);
		expect(state.stats.tokens.total).toBe(1200);
		expect(state.stats.cost).toBe(0.05);

		expect(state.stats.contextUsage.tokens).toBe(1800);
		expect(state.stats.contextUsage.contextWindow).toBe(200_000);
		expect(state.stats.contextUsage.percent).toBe(1);

		emitted.length = 0;
		await session.prompt("第二问");
		capturedSink.onTurnComplete({
			usage: {
				inputTokens: 2000,
				outputTokens: 300,
				cacheReadTokens: 1500,
				cacheWriteTokens: 0,
				costUSD: 0.08,
			},
			costUSD: 0.08,
			model: "claude-3-7-sonnet-20250219",
		});

		session.flushSnapshot(true);
		snapshots = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot");
		state = snapshots[snapshots.length - 1].state;

		expect(state.stats.totalMessages).toBe(4);
		expect(state.stats.tokens.input).toBe(3000);
		expect(state.stats.tokens.output).toBe(500);
		expect(state.stats.tokens.cacheRead).toBe(2000);
		expect(state.stats.tokens.total).toBe(3500);
		expect(state.stats.cost).toBeCloseTo(0.13, 5);

		expect(state.stats.contextUsage.tokens).toBe(3800);
		expect(state.stats.contextUsage.percent).toBe(2);

		session.dispose();
	});

	it("跨会话切换时，底栏统计数据独立隔离与恢复", async () => {
		const emitted: ServerMessage[] = [];
		let capturedSink: any = null;
		const mockDriver = {
			id: "mock",
			name: "Mock Driver",
			createSession: async () => `sess-${Date.now()}`,
			resumeSession: async () => {},
			getActiveSessionId: () => "sess-1",
			sendPrompt: async (_prompt: string, _attach: any, sink: any) => {
				capturedSink = sink;
			},
			abort: async () => {},
			dispose: () => {},
		} as any;

		const session = new UniversalSession({
			clientId: "switch-conv-stats-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver: mockDriver,
		});

		await session.prompt("会话 1 问题");
		capturedSink.onTurnComplete({
			usage: { inputTokens: 500, outputTokens: 100, costUSD: 0.02 },
			costUSD: 0.02,
		});
		session.flushSnapshot(true);
		const conv1Id = (session as any).activeConvId;

		let state = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!
			.state;
		expect(state.stats.cost).toBe(0.02);

		await session.newChat();
		session.flushSnapshot(true);
		state = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!
			.state;
		expect(state.stats.cost).toBe(0);

		await session.switchConversation(conv1Id);
		session.flushSnapshot(true);
		state = emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!
			.state;
		expect(state.stats.cost).toBe(0.02);

		session.dispose();
	});

	it("累计口径的成本读数按对话取差分：同一读数重复上报不重复计，回退时以读数为增量", async () => {
		const emitted: ServerMessage[] = [];
		let capturedSink: any = null;
		const mockDriver = {
			id: "mock",
			name: "Mock Driver",
			createSession: async () => "sess-cost",
			resumeSession: async () => {},
			getActiveSessionId: () => "sess-cost",
			sendPrompt: async (_prompt: string, _attach: any, sink: any) => {
				capturedSink = sink;
			},
			abort: async () => {},
			dispose: () => {},
		} as any;
		const session = new UniversalSession({
			clientId: "cumulative-cost-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver: mockDriver,
		});
		const costNow = () =>
			emitted.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").pop()!.state.stats
				.cost;

		// 第一轮：引擎报会话累计 0.50
		await session.prompt("第一问");
		capturedSink.onTurnComplete({ usage: { costUSD: 0.5, costBasis: "cumulative" } });
		session.flushSnapshot(true);
		expect(costNow()).toBeCloseTo(0.5, 10);

		// 第二轮：引擎的累计值没变（同一读数）→ 本回合成本 0
		await session.prompt("第二问");
		capturedSink.onTurnComplete({ usage: { costUSD: 0.5, costBasis: "cumulative" } });
		session.flushSnapshot(true);
		expect(costNow()).toBeCloseTo(0.5, 10);

		// 第三轮：累计值涨到 0.80 → 本回合 0.30
		await session.prompt("第三问");
		capturedSink.onTurnComplete({ usage: { costUSD: 0.8, costBasis: "cumulative" } });
		session.flushSnapshot(true);
		expect(costNow()).toBeCloseTo(0.8, 10);

		// 第四轮：计数器被重置（读数 0.08 < 上次 0.80）→ 读数本身就是增量
		await session.prompt("第四问");
		capturedSink.onTurnComplete({ usage: { costUSD: 0.08, costBasis: "cumulative" } });
		session.flushSnapshot(true);
		expect(costNow()).toBeCloseTo(0.88, 10);

		session.dispose();
	});

	it("回合进行中的 usage_update 就刷新底栏上下文占用，不等到回合结束（issue #1082）", async () => {
		// 不给 models.json 写 contextWindow：窗口应当由引擎上报（`usage_update.size`）学到，
		// 这正是 agy 的现实（1M 窗口的模型在本地表里没有条目）。
		writeFileSync(
			join(testAgentDir, "models.json"),
			JSON.stringify({ providers: { anthropic: { models: [{ id: "default" }] } } }),
			"utf8",
		);
		const emitted: ServerMessage[] = [];
		let capturedSink: any = null;
		let finishTurn: (() => void) | undefined;
		const mockDriver = {
			id: "mock",
			name: "Mock Driver",
			createSession: async () => "sess-1",
			resumeSession: async () => {},
			getActiveSessionId: () => "sess-1",
			// 回合迟迟不结束：这正是 #1082 的现场（一次长回合里底栏数字冻住）。
			sendPrompt: (_prompt: string, _attach: any, sink: any) =>
				new Promise<void>((resolve) => {
					capturedSink = sink;
					finishTurn = resolve;
				}),
			abort: async () => {},
			dispose: () => {},
		} as any;

		const session = new UniversalSession({
			clientId: "live-context-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver: mockDriver,
		});

		const turn = session.prompt("跑一个长任务");
		await vi.waitFor(() => expect(capturedSink).not.toBeNull());
		// 回合中途出的是增量帧（基线已在），所以两种帧都要认。
		const latestStats = () => {
			const frames = emitted.filter(
				(m): m is Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> =>
					m.type === "snapshot" || m.type === "snapshot_delta",
			);
			return frames.pop()!.state.stats!;
		};
		const usageNow = () => latestStats().contextUsage;

		capturedSink.onUsageUpdate({ contextTokens: 350_242, contextWindow: 1_048_576 });
		// 节流窗口 60ms：既不阻塞回合，也能在同一回合内上屏。
		await vi.waitFor(() => expect(usageNow().tokens).toBe(350_242));
		expect(usageNow()).toMatchObject({ contextWindow: 1_048_576, percent: 33 });

		// 引擎报出压缩后的读数 → 同一个回合内立刻回落
		capturedSink.onUsageUpdate({ contextTokens: 12_000, contextWindow: 1_048_576 });
		await vi.waitFor(() => expect(usageNow().tokens).toBe(12_000));
		expect(usageNow().percent).toBe(1);

		// 回合结束时以最终值为准
		finishTurn?.();
		capturedSink.onTurnComplete({ usage: { inputTokens: 1_000, outputTokens: 100, contextTokens: 12_500 } });
		await turn;
		expect(usageNow()).toMatchObject({ tokens: 12_500, percent: 1 });
		expect(latestStats().tokens.input).toBe(1_000);

		session.dispose();
	});
});
