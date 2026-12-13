import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UniversalSessionStore,
	UniversalSession,
	MockAgentDriver,
	InternalMcpRegistry,
	internalMcpRegistry,
	unwrapInternalMcpToolName,
	isInternalMcpToolEligible,
	type InternalMcpEndpoint,
} from "../../server/universal/index.js";
import { ClientStateStore } from "../../server/client-state.js";
import { withInternalMcpServer, INTERNAL_MCP_SERVER_NAME } from "../../server/universal/engine-mcp.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";
import { foldSnapshotFrames } from "../helpers/snapshot-frames.js";

function lastSnapshotState(outbox: ServerMessage[]): UiState {
	const folded = foldSnapshotFrames(outbox);
	if (!folded) throw new Error("No snapshot emitted in outbox");
	return folded;
}

function lastConversationTitle(outbox: ServerMessage[], convId: string): string | undefined {
	for (let i = outbox.length - 1; i >= 0; i--) {
		const m = outbox[i];
		if (m.type === "conversations") {
			return m.conversations.find((c) => c.id === convId)?.title;
		}
	}
	return undefined;
}

describe("通用底座 Marker 注入与内置 MCP Bridge", () => {
	let tempDir: string;
	let store: UniversalSessionStore;
	let outbox: ServerMessage[];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-universal-markers-mcp-"));
		store = new UniversalSessionStore(tempDir);
		outbox = [];
	});

	afterEach(() => {
		if (existsSync(tempDir)) {
			try {
				rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	it("1. Marker 引导注入、执行并从展示消息中剥离", async () => {
		let receivedAppendix = "";
		class MarkerMockDriver extends MockAgentDriver {
			override setSystemPromptAppendix(appendix: string): void {
				receivedAppendix = appendix;
			}
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				sink.onTextDelta("你好世界 [[conv:rename:新标题]] [[notify:info:完成]]");
				sink.onTurnComplete();
			}
		}

		const driver = new MarkerMockDriver(tempDir);
		const session = new UniversalSession({
			clientId: "marker-test",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			driver,
			driverFactory: () => new MarkerMockDriver(tempDir),
			lang: "zh",
		});

		await session.newChat();
		await session.setSettings({ disabledMarkers: [] });
		await session.prompt("测试 marker");
		await new Promise((r) => setTimeout(r, 10));

		expect(receivedAppendix).toContain("Inline Markers");
		const snap = lastSnapshotState(outbox);
		const assistantMsg = snap.messages.find((m) => m.role === "assistant");
		const textBlock = assistantMsg?.content.find((b) => b.type === "text") as
			{ type: "text"; text: string } | undefined;
		expect(textBlock?.text).toBe("你好世界");
		expect(lastConversationTitle(outbox, snap.sessionId ?? "")).toBe("新标题");

		// 关闭所有 marker 后，引导应为空
		await session.setSettings({ disabledMarkers: ["conv", "notify", "action", "suggest"] });
		await session.prompt("再次测试");
		expect(receivedAppendix).toBe("");

		session.dispose();
	});

	it("2. 流式分片跨 [[...]] 边界时也能正确剥离", async () => {
		class SplitMarkerDriver extends MockAgentDriver {
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				sink.onTextDelta("正文开始 [[conv:ren");
				sink.onTextDelta("ame:分片标题]] 结束");
				sink.onTurnComplete();
			}
		}

		const driver = new SplitMarkerDriver(tempDir);
		const session = new UniversalSession({
			clientId: "split-marker-test",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			driver,
			driverFactory: () => new SplitMarkerDriver(tempDir),
			lang: "zh",
		});

		await session.newChat();
		await session.setSettings({ disabledMarkers: [] });
		await session.prompt("测试分片");
		await new Promise((r) => setTimeout(r, 10));

		const snap = lastSnapshotState(outbox);
		const assistantMsg = snap.messages.find((m) => m.role === "assistant");
		const textBlock = assistantMsg?.content.find((b) => b.type === "text") as
			{ type: "text"; text: string } | undefined;
		expect(textBlock?.text).toBe("正文开始  结束");
		expect(lastConversationTitle(outbox, snap.sessionId ?? "")).toBe("分片标题");

		session.dispose();
	});

	it("3. 外部引擎 mcp__pi_host__ 工具名应还原为原生工具名", async () => {
		class McpToolDriver extends MockAgentDriver {
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				sink.onToolStart("call_1", `mcp__${INTERNAL_MCP_SERVER_NAME}__browser_page`, { url: "https://example.com" });
				sink.onToolEnd("call_1", { output: "ok" });
				sink.onTurnComplete();
			}
		}

		const driver = new McpToolDriver(tempDir);
		const session = new UniversalSession({
			clientId: "unwrap-test",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			driver,
			driverFactory: () => new McpToolDriver(tempDir),
			lang: "zh",
		});

		await session.newChat();
		await session.prompt("打开网页");

		const snap = lastSnapshotState(outbox);
		const assistantMsg = snap.messages.find((m) => m.role === "assistant");
		const toolCall = assistantMsg?.content.find((b) => b.type === "toolCall") as
			{ type: "toolCall"; name: string } | undefined;
		expect(toolCall?.name).toBe("browser_page");
		expect(unwrapInternalMcpToolName("mcp__pi_host__terminal")).toBe("terminal");
		expect(unwrapInternalMcpToolName("mcp__other__tool")).toBe("mcp__other__tool");

		session.dispose();
	});

	it("4. InternalMcpRegistry JSON-RPC 鉴权、tools/list 与 tools/call", async () => {
		const registry = new InternalMcpRegistry();
		const token = registry.register({
			clientId: "c1",
			conversationId: "conv-1",
			cwd: tempDir,
			listTools: () => [
				{
					name: "echo_host",
					description: "Echo from host",
					inputSchema: { type: "object", properties: { msg: { type: "string" } } },
					execute: async (args) => ({ output: `host:${String(args.msg ?? "")}` }),
				},
			],
		});

		const unauth = await registry.handleJsonRpc("bad-token", { jsonrpc: "2.0", id: 1, method: "tools/list" });
		expect(unauth.status).toBe(401);

		const init = await registry.handleJsonRpc(token, { jsonrpc: "2.0", id: 1, method: "initialize" });
		expect(init.status).toBe(200);
		expect((init.body?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe(INTERNAL_MCP_SERVER_NAME);

		const list = await registry.handleJsonRpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect((list.body?.result as { tools?: Array<{ name: string }> })?.tools?.map((t) => t.name)).toEqual([
			"echo_host",
		]);

		const call = await registry.handleJsonRpc(token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "echo_host", arguments: { msg: "hi" } },
		});
		expect((call.body?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text).toBe("host:hi");

		registry.unregister(token);
		const afterRevoke = await registry.handleJsonRpc(token, { jsonrpc: "2.0", id: 4, method: "ping" });
		expect(afterRevoke.status).toBe(401);
	});

	it("5. withInternalMcpServer 应合并宿主 HTTP MCP 配置", () => {
		const merged = withInternalMcpServer(
			{ user_mcp: { command: "npx", args: ["-y", "foo"] } },
			{ url: "http://127.0.0.1:8080/__pi/internal-mcp", token: "secret-tok" },
		);
		expect(Object.keys(merged)).toEqual(["user_mcp", INTERNAL_MCP_SERVER_NAME]);
		expect(merged[INTERNAL_MCP_SERVER_NAME]).toEqual({
			type: "http",
			url: "http://127.0.0.1:8080/__pi/internal-mcp",
			headers: { Authorization: "Bearer secret-tok" },
		});
	});

	it("6. UniversalSession 应向支持 HTTP MCP 的驱动注入宿主工具并按 disabledAgentTools 过滤", async () => {
		let capturedEndpoint: InternalMcpEndpoint | null = null;
		let listedToolNames: string[] = [];
		let blockedCallStatus = 0;
		let blockedCallErrorCode: number | undefined;

		class HttpMcpMockDriver extends MockAgentDriver {
			override readonly capabilities = {
				supportsTreeFork: false,
				supportsHistoryEdit: false,
				supportsToolPromptOverride: false,
				supportsModelSwitch: true,
				supportsThinkingLevels: true,
				mcpTransport: "http" as const,
			};
			override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
				capturedEndpoint = endpoint;
			}
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				if (capturedEndpoint) {
					const listRes = await internalMcpRegistry.handleJsonRpc(capturedEndpoint.token, {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/list",
					});
					listedToolNames = ((listRes.body?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
						(t) => t.name,
					);
					const blockedRes = await internalMcpRegistry.handleJsonRpc(capturedEndpoint.token, {
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "lsp", arguments: {} },
					});
					blockedCallStatus = blockedRes.status;
					blockedCallErrorCode = blockedRes.body?.error?.code;
				}
				sink.onTextDelta("done");
				sink.onTurnComplete();
			}
		}

		const stateStore = new ClientStateStore(join(tempDir, "client-state.json"));
		const driver = new HttpMcpMockDriver(tempDir);
		const session = new UniversalSession({
			clientId: "mcp-tools-test",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			stateStore,
			driver,
			driverFactory: () => new HttpMcpMockDriver(tempDir),
			internalMcpUrl: () => "http://127.0.0.1:19999/__pi/internal-mcp",
			pluginToolsProvider: () => [
				{
					name: "custom_plugin_tool",
					label: "Custom Plugin Tool",
					description: "Dynamic plugin tool",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
				{
					// 已有独立 engine-mcp 通道的 mcp__* 以及显式排除名单中的工具不应重复注入
					name: "mcp__ext__foo",
					description: "external mcp",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
				{
					name: "bash",
					description: "native bash",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
			],
			lang: "zh",
		});

		await session.newChat();
		await session.setSettings({
			toolBridge: {
				engine: "claude",
				enabled: true,
				disabledHostTools: ["lsp"],
				disabledPluginTools: [],
			},
		});
		await session.prompt("检查宿主工具");

		expect(listedToolNames).toContain("terminal");
		expect(listedToolNames).toContain("browser_page");
		expect(listedToolNames).toContain("browser_script");
		expect(listedToolNames).toContain("browser_design");
		expect(listedToolNames).toContain("present_files");
		expect(listedToolNames).toContain("patch");
		expect(listedToolNames).toContain("agent_bot");
		expect(listedToolNames).toContain("custom_plugin_tool");
		expect(listedToolNames).not.toContain("lsp");
		expect(listedToolNames).not.toContain("mcp__ext__foo");
		expect(listedToolNames).not.toContain("bash");
		expect(isInternalMcpToolEligible("read")).toBe(false);
		expect(isInternalMcpToolEligible("compact_context")).toBe(false);
		// 派单走统一的 `conversation`（宿主侧模板/模型），不再有外部引擎专属的第二个派单工具。
		expect(isInternalMcpToolEligible("conversation")).toBe(true);
		expect(listedToolNames).toContain("conversation");
		expect(isInternalMcpToolEligible("future_custom_tool")).toBe(true);
		expect(blockedCallStatus).toBe(200);
		expect(blockedCallErrorCode).toBe(-32602);
		// 回合结束后 token 应被吊销且 driver.setInternalMcp(null) 已清理
		expect(capturedEndpoint).toBeNull();

		// 关闭 internalMcpEnabled 后，不再注入内部 MCP
		listedToolNames = [];
		await session.setSettings({
			toolBridge: {
				engine: "claude",
				enabled: false,
				disabledHostTools: ["lsp"],
				disabledPluginTools: [],
			},
		});
		await session.prompt("关闭后再次测试");
		expect(listedToolNames).toEqual([]);
		expect(capturedEndpoint).toBeNull();

		session.dispose();
	});

	it("7. 支持进程内 ToolSource 的引擎拿到同一份宿主工具清单（且不再走内部 MCP）", async () => {
		let capturedTools: string[] | null = null;
		let capturedEndpoint: InternalMcpEndpoint | null = null;
		const seenTransportCalls: Array<string[] | null> = [];
		/** 回合进行中（`sendPrompt` 里）看到的那一份：回合结束会被撤下，事后看不到。 */
		const toolsDuringTurn: Array<string[] | null> = [];

		class InProcessMockDriver extends MockAgentDriver {
			override readonly capabilities = {
				supportsModelSwitch: true,
				supportsThinkingLevels: true,
				inProcessTools: true as const,
				mcpTransport: "none" as const,
			};
			override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
				capturedEndpoint = endpoint;
			}
			override setInternalTools(tools: readonly { name: string }[] | null): void {
				seenTransportCalls.push(tools ? tools.map((t) => t.name) : null);
				capturedTools = tools ? tools.map((t) => t.name) : null;
			}
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				sink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				toolsDuringTurn.push(capturedTools);
				sink.onTextDelta("done");
				sink.onTurnComplete();
			}
		}

		const stateStore = new ClientStateStore(join(tempDir, "client-state.json"));
		const driver = new InProcessMockDriver(tempDir);
		const session = new UniversalSession({
			clientId: "in-process-tools-test",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			stateStore,
			driver,
			driverFactory: () => new InProcessMockDriver(tempDir),
			engine: "keel",
			internalMcpUrl: () => "http://127.0.0.1:19999/__pi/internal-mcp",
			pluginToolsProvider: () => [
				{
					name: "custom_plugin_tool",
					label: "Custom Plugin Tool",
					description: "Dynamic plugin tool",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
			],
			lang: "zh",
		});

		await session.newChat();
		// keel 的宿主工具开关就是设置页给 keel 看的那一份全局名单（`disabledAgentTools`）：
		// 没有 `toolBridgeByEngine.keel` 这种旁路，所以宿主侧与引擎侧不可能各筛一套。
		await session.setSettings({ disabledAgentTools: ["lsp"] });
		await session.prompt("检查进程内工具通道");

		// 同一份 `buildInternalMcpTools()`：与 HTTP 通道逐项同名，排表只有一份。
		expect(toolsDuringTurn[0]).toContain("present_files");
		expect(toolsDuringTurn[0]).toContain("conversation");
		expect(toolsDuringTurn[0]).toContain("custom_plugin_tool");
		expect(toolsDuringTurn[0]).not.toContain("lsp");
		expect(toolsDuringTurn[0]).not.toContain("bash");
		// 两条运输方式互斥：进程内收了就不再开 HTTP 端点（否则模型上下文里两份同名工具）。
		expect(capturedEndpoint).toBeNull();
		// 回合结束必须撤下，不得把上一轮的清单留成下一轮的默认值。
		expect(seenTransportCalls[seenTransportCalls.length - 1]).toBeNull();

		// 关桥后是空清单（不是"留旧值"）：`null` 在这个口上就是"这一轮没有宿主工具"。
		await session.setSettings({ internalMcpEnabled: false });
		await session.prompt("关桥后再次测试");
		expect(toolsDuringTurn[toolsDuringTurn.length - 1] ?? []).toEqual([]);

		session.dispose();
	});
});
