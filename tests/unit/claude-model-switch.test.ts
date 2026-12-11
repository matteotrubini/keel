import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClaudeAcpDriver } from "../../server/universal/drivers/claude-acp-driver.js";
import { buildClaudeSpawnEnv, splitClaudeModelId } from "../../server/universal/drivers/claude-catalog.js";
import { ClientStateStore } from "../../server/client-state.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";
import { foldSnapshotFrames } from "../helpers/snapshot-frames.js";

describe("Claude 引擎模型切换与状态联动", () => {
	let testAgentDir: string;
	let testDataDir: string;
	let store: UniversalSessionStore;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-claude-model-test-agent-"));
		testDataDir = mkdtempSync(join(tmpdir(), "pi-claude-model-test-data-"));
		store = new UniversalSessionStore(testDataDir);
	});

	afterEach(() => {
		try {
			rmSync(testAgentDir, { recursive: true, force: true });
			rmSync(testDataDir, { recursive: true, force: true });
		} catch {}
	});

	it("Claude 引擎初始状态能够与官方首选模型正确对齐", async () => {
		const emitted: ServerMessage[] = [];
		const driver = new ClaudeAcpDriver(process.cwd(), { agentDir: testAgentDir });
		const session = new UniversalSession({
			clientId: "test-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});

		session.flushSnapshot(true);
		await session.listModels();

		const modelsMsg = emitted.find((m): m is Extract<ServerMessage, { type: "models" }> => m.type === "models");

		// 出帧策略是单源：纯追加 / 仅 light 变化都发 `snapshot_delta`，所以按客户端规矩折帧。
		const latestState: UiState = foldSnapshotFrames(emitted)!;
		expect(modelsMsg).toBeDefined();
		expect(latestState.model).toBeDefined();

		const currentModelId = `${latestState.model!.provider}/${latestState.model!.id}`;
		expect(currentModelId).toBe("claude-code/default");

		const firstModel = modelsMsg!.models[0];
		expect(currentModelId).toBe(firstModel.id);
		expect(latestState.model!.name).toBe(firstModel.name);

		session.dispose();
	});

	it("在 Claude 引擎下切换到官方其他模型（如 Sonnet 别名）时，状态、名称与前端计算 ID 完整更新", async () => {
		const emitted: ServerMessage[] = [];
		const driver = new ClaudeAcpDriver(process.cwd(), { agentDir: testAgentDir });
		const session = new UniversalSession({
			clientId: "test-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});

		await session.listModels();
		// 不清空帧队列：增量帧要接着前面的基线折（清空后第一帧是 delta，折不出状态）。

		await session.setModel("claude-code/sonnet");

		const notices = emitted.filter((m): m is Extract<ServerMessage, { type: "notice" }> => m.type === "notice");

		const state: UiState = foldSnapshotFrames(emitted)!;

		expect(state.model?.id).toBe("sonnet");
		expect(state.model?.provider).toBe("claude-code");

		expect(state.model?.name).toBe("Sonnet (latest)");

		const currentModelId = `${state.model?.provider}/${state.model?.id}`;
		expect(currentModelId).toBe("claude-code/sonnet");

		expect(notices.some((n) => n.text?.includes("Sonnet (latest)"))).toBe(true);

		session.dispose();
	});

	it("在 Claude 引擎下切换到 models.json 中配置的自定义代理模型时，正确解构并更新", async () => {
		writeFileSync(
			join(testAgentDir, "models.json"),
			JSON.stringify({
				providers: {
					"my-proxy": {
						name: "专用中转站",
						baseUrl: "https://proxy.ai/v1",
						apiKey: "sk-proxy-key",
						models: [{ id: "claude-3-7-sonnet", name: "Claude 3.7 (代理)" }],
					},
				},
			}),
			"utf8",
		);

		const emitted: ServerMessage[] = [];
		const driver = new ClaudeAcpDriver(process.cwd(), { agentDir: testAgentDir });
		const session = new UniversalSession({
			clientId: "test-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: (msg) => emitted.push(msg),
			store,
			driver,
		});

		await session.listModels();
		const modelsMsg = emitted.find((m): m is Extract<ServerMessage, { type: "models" }> => m.type === "models");
		expect(modelsMsg).toBeDefined();

		const custom = modelsMsg!.models.find((m) => m.id === "my-proxy/claude-3-7-sonnet");
		expect(custom).toBeDefined();
		expect(custom?.provider).toBe("my-proxy");

		// 不清空帧队列：增量帧要接着前面的基线折（清空后第一帧是 delta，折不出状态）。
		await session.setModel("my-proxy/claude-3-7-sonnet");

		const state: UiState = foldSnapshotFrames(emitted)!;

		expect(state.model?.id).toBe("claude-3-7-sonnet");
		expect(state.model?.provider).toBe("my-proxy");
		expect(state.model?.name).toBe("Claude 3.7 (代理)");

		const currentModelId = `${state.model?.provider}/${state.model?.id}`;
		expect(currentModelId).toBe("my-proxy/claude-3-7-sonnet");

		session.dispose();
	});

	it("已保存的旧版 Claude 3.x 模型（已下线）迁移为 CLI 默认，并同步到驱动", async () => {
		const stateStore = new ClientStateStore(join(testDataDir, "client-state.json"));
		stateStore.saveProjectModel("legacy-client", process.cwd(), "claude-code/claude-3-7-sonnet-20250219", "claude");
		const driver = new ClaudeAcpDriver(process.cwd(), { agentDir: testAgentDir, defaultModel: "opus" });
		const session = new UniversalSession({
			clientId: "legacy-client",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			send: () => {},
			store,
			stateStore,
			driver,
		});
		// 已下线的 3.x 存量 id 被归一化成 CLI 默认，并同步到驱动（驱动存带命名空间的规范 id，
		// 只有 `getCurrentModel()` 报给引擎时才剥前缀）。
		expect((driver as any).model).toBe("claude-code/default");
		session.dispose();
	});

	describe("Claude 引擎对话与流式渲染全链路测试", () => {
		it("完整测试对话提问、流式 Thinking 与正文增量、消息落盘与完成周期", async () => {
			const emitted: ServerMessage[] = [];
			let capturedSink: any = null;
			let sentPromptText = "";
			const mockDriver = {
				id: "claude-code",
				name: "Claude Code",
				currentModel: "claude-3-7-sonnet-20250219",
				createSession: async () => "sess-1",
				resumeSession: async () => {},
				getActiveSessionId: () => "sess-1",
				sendPrompt: async (prompt: string, _attach: any, sink: any) => {
					sentPromptText = prompt;
					capturedSink = sink;
				},
				abort: async () => {},
				listModels: async () => [
					{ id: "claude-3-7-sonnet-20250219", name: "Claude 3.7 Sonnet" },
					{ id: "claude-3-5-sonnet-20241022", name: "Claude 3.5 Sonnet" },
				],
				setModel: async (_m: string) => {},
				setCwd: () => {},
				dispose: () => {},
			} as any;

			const session = new UniversalSession({
				clientId: "chat-test-client",
				cwd: process.cwd(),
				agentDir: testAgentDir,
				send: (msg) => emitted.push(msg),
				store,
				driver: mockDriver,
			});

			await session.prompt("你好，请帮我分析一下代码");
			expect(sentPromptText).toBe("你好，请帮我分析一下代码");
			expect(session.isStreaming).toBe(true);

			const firstState = foldSnapshotFrames(emitted)!;
			expect(firstState.messages.length).toBe(1);
			expect(firstState.messages[0].role).toBe("user");
			expect(firstState.messages[0].content).toEqual([{ type: "text", text: "你好，请帮我分析一下代码" }]);

			capturedSink.onThinkingDelta("正在分析项目结构...");
			const delta1 = emitted.filter(
				(m): m is Extract<ServerMessage, { type: "message_delta" }> => m.type === "message_delta",
			);
			expect(delta1.length).toBeGreaterThan(0);
			expect((delta1[0].assistantMessageEvent as any)?.delta).toBe("正在分析项目结构...");

			capturedSink.onTextDelta("代码结构很清晰");
			const delta2 = emitted.filter(
				(m): m is Extract<ServerMessage, { type: "message_delta" }> => m.type === "message_delta",
			);
			expect(delta2.some((d) => (d.assistantMessageEvent as any)?.delta?.includes("代码结构很清晰"))).toBe(true);

			capturedSink.onToolStart("call-1", "Read", { file_path: "package.json" });
			capturedSink.onToolEnd("call-1", { output: '{"name": "test"}' });

			capturedSink.onTurnComplete({
				model: "claude-3-7-sonnet-20250219",
				usage: { inputTokens: 100, outputTokens: 50 },
			});
			expect(session.isStreaming).toBe(false);

			session.flushSnapshot(true);
			const finalState = foldSnapshotFrames(emitted)!;
			expect(finalState.messages.length).toBe(3);

			const assistantMsg = finalState.messages[1];
			expect(assistantMsg.role).toBe("assistant");
			expect(assistantMsg.content).toEqual([
				{ type: "thinking", thinking: "正在分析项目结构..." },
				{ type: "text", text: "代码结构很清晰" },
				{ type: "toolCall", id: "call-1", name: "Read", argumentsText: '{\n  "file_path": "package.json"\n}' },
			]);

			session.dispose();
		});

		it("多轮对话在切换模型后能保留历史并在新模型下继续", async () => {
			const emitted: ServerMessage[] = [];
			let currentModelInDriver = "claude-code/opus";
			let lastTurnModel = "";
			const mockDriver = {
				id: "claude-code",
				name: "Claude Code",
				currentModel: currentModelInDriver,
				createSession: async () => "sess-2",
				resumeSession: async () => {},
				getActiveSessionId: () => "sess-2",
				sendPrompt: async (prompt: string, _attach: any, sink: any) => {
					sink.onTextDelta(`回答: ${prompt}`);
					lastTurnModel = currentModelInDriver;
					sink.onTurnComplete({ model: currentModelInDriver });
				},
				abort: async () => {},
				listModels: async () => [
					{ id: "opus", name: "Opus (latest)" },
					{ id: "sonnet", name: "Sonnet (latest)" },
				],
				setModel: async (_m: string) => {
					currentModelInDriver = _m;
				},
				setCwd: () => {},
				dispose: () => {},
			} as any;

			const session = new UniversalSession({
				clientId: "multi-turn-client",
				cwd: process.cwd(),
				agentDir: testAgentDir,
				send: (msg) => emitted.push(msg),
				store,
				driver: mockDriver,
			});

			await session.prompt("第一轮问题");
			// The driver is synced to the UI model (CLI default) at construction, not left on its own default.
			expect(lastTurnModel).toBe("default");

			await session.setModel("claude-code/sonnet");

			await session.prompt("第二轮问题");
			expect(lastTurnModel).toBe("claude-code/sonnet");

			session.flushSnapshot(true);
			const finalState = foldSnapshotFrames(emitted)!;

			expect(finalState.messages.length).toBe(4);
			expect(finalState.messages[0].content).toEqual([{ type: "text", text: "第一轮问题" }]);
			expect(finalState.messages[1].content).toEqual([{ type: "text", text: "回答: 第一轮问题" }]);
			expect(finalState.messages[2].content).toEqual([{ type: "text", text: "第二轮问题" }]);
			expect(finalState.messages[3].content).toEqual([{ type: "text", text: "回答: 第二轮问题" }]);

			session.dispose();
		});

		it("官方模型保证原生纯净环境变量，严禁注入 models.json 的代理与凭据", () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						anthropic: {
							baseUrl: "https://tainted-proxy.example.com",
							apiKey: "sk-tainted-key",
						},
					},
				}),
				"utf8",
			);
			writeFileSync(
				join(testAgentDir, "auth.json"),
				JSON.stringify({
					anthropic: "sk-auth-tainted-key",
				}),
				"utf8",
			);

			expect(splitClaudeModelId("default").provider).toBeNull();
			const officialEnv = buildClaudeSpawnEnv({ agentDir: testAgentDir, provider: null });
			expect(officialEnv.ANTHROPIC_BASE_URL).toBeUndefined();
			expect(officialEnv.ANTHROPIC_API_KEY).toBeUndefined();
			expect(officialEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
			expect(officialEnv.NO_COLOR).toBe("1");

			// 只有显式挂了 provider 的模型才拿代理地址与凭据（ACP 驱动的 `buildEnv()` 只在这种情况下
			// 才调目录的 spawn 环境：官方模型根本不过手）。
			const proxyEnv = buildClaudeSpawnEnv({ agentDir: testAgentDir, provider: "anthropic" });
			expect(proxyEnv.ANTHROPIC_BASE_URL).toBe("https://tainted-proxy.example.com");
			expect(proxyEnv.ANTHROPIC_API_KEY).toBe("sk-tainted-key");
		});
	});
});
