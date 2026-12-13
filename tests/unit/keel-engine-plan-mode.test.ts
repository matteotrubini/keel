/**
 * 计划模式守卫（文档 §五 不变量「模式 = 门禁 + 提示词槽 + 工具」/ §七 步骤 5 的第一刀）。
 *
 * 为什么要有：计划模式曾经只是一个开关——`set_plan_mode` 对通用引擎是空操作，引擎不拦写、
 * 提示词也不提「只规划不实施」。现在三段齐了才允许能力位 `planMode` 为真：
 * 门禁（引擎中间件 + 宿主判定单源）、提示词槽、`plan_update` 工具。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	PluginHost,
	PiAiTransport,
	createPlanModeGate,
	createToolRegistryPlugin,
	textResult,
	type ToolResult,
} from "../../keel-engine/src/index.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import { hostPlanModePolicy } from "../../server/plan-mode-bridge.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { InternalMcpToolDef } from "../../server/universal/internal-mcp.js";
import { MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";
import { foldSnapshotFrames } from "../helpers/snapshot-frames.js";

function lastSnapshotState(outbox: ServerMessage[]): UiState {
	const folded = foldSnapshotFrames(outbox);
	if (!folded) throw new Error("No snapshot emitted");
	return folded;
}

function sink(): AgentEventSink & { texts: string[] } {
	const texts: string[] = [];
	return {
		texts,
		onTextDelta: (delta) => {
			texts.push(delta);
		},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolEnd: () => {},
		onTurnComplete: () => {},
		onError: (err) => {
			throw new Error(String(err));
		},
	};
}

function hostTool(name: string, seen?: Array<Record<string, unknown>>): InternalMcpToolDef {
	return {
		name,
		description: name,
		inputSchema: { type: "object", properties: {} },
		execute: async (args) => {
			seen?.push(args);
			return { output: "ok" };
		},
	};
}

describe("计划模式门禁（引擎中间件）", () => {
	it("开启时拦住被判定为写的工具、关闭后完全恢复；判定逻辑由宿主注入", async () => {
		const gate = createPlanModeGate({
			denial: ({ toolName }) => (toolName === "write" ? "plan mode: write refused" : null),
		});
		const host = new PluginHost([
			createToolRegistryPlugin(),
			gate.plugin,
			{
				id: "fake-tools",
				requires: ["tools"],
				apply(ctx) {
					ctx.effect(
						ctx.get("tools").register({
							name: "write",
							description: "write",
							parameters: { type: "object", properties: {} },
							execute: async (): Promise<ToolResult> => textResult("wrote"),
						}),
					);
				},
			},
		]);
		await host.start();
		const tools = host.get("tools");
		const run = () =>
			tools.execute({ name: "write", callId: "c1", args: {}, sessionId: "s", signal: new AbortController().signal });

		expect((await run()).isError).toBeFalsy();
		gate.setEnabled(true);
		const denied = await run();
		expect(denied.isError).toBe(true);
		expect(denied.content.map((b) => (b.type === "text" ? b.text : "")).join("")).toContain("write refused");
		gate.setEnabled(false);
		expect((await run()).isError).toBeFalsy();

		await host.dispose();
	});
});

describe("计划模式：驱动层（门禁 + 提示词 + 工具）", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-plan-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxTransport() {
		const faux = fauxProvider({ provider: "faux-plan", models: [{ id: "m1", name: "Faux Plan" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const transport = new PiAiTransport({ models });
		// 提示词槽是会话期 compose 出来的（不在 getPromptPreview 的模板渲染里），所以直接看模型请求。
		const systemPrompts: string[] = [];
		const orig = transport.stream.bind(transport);
		transport.stream = ((req) => {
			systemPrompts.push(req.systemPrompt);
			return orig(req);
		}) as typeof transport.stream;
		return { faux, transport, systemPrompts };
	}

	it("开启后 write 被拒（文件不生成）、plan_update 放行；关闭后 write 恢复", async () => {
		const { faux, transport, systemPrompts } = createFauxTransport();
		const planCalls: Array<Record<string, unknown>> = [];
		const toolEnds = new Map<string, { output?: string; error?: string }>();
		const recordSink: AgentEventSink = {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, result) => {
				toolEnds.set(callId, result);
			},
			onTurnComplete: () => {},
			onError: (err) => {
				throw new Error(String(err));
			},
		};

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("write", { path: "blocked.txt", content: "nope" }, { id: "w1" }),
					fauxToolCall("plan_update", { steps: [{ id: "s1", content: "step" }] }, { id: "p1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("plan ready"),
			fauxAssistantMessage([fauxToolCall("write", { path: "allowed.txt", content: "ok" }, { id: "w2" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("written"),
		]);

		const driver = new KeelAgentDriver(workspace, { transport, planModePolicy: hostPlanModePolicy });
		await driver.setModel("faux-plan/m1");
		driver.setInternalTools([hostTool("plan_update", planCalls)]);

		driver.setPlanMode(true);
		await driver.sendPrompt("plan it", undefined, recordSink);

		expect(toolEnds.get("w1")?.error).toContain("计划模式");
		expect(existsSync(join(workspace, "blocked.txt"))).toBe(false);
		expect(toolEnds.get("p1")?.error).toBeUndefined();
		expect(planCalls).toHaveLength(1);
		// 提示词槽：计划模式说明真的进了模型看到的系统提示词（只规划不实施）。
		expect(systemPrompts[0]).toContain("Plan mode");

		driver.setPlanMode(false);
		await driver.sendPrompt("now implement", undefined, recordSink);

		expect(toolEnds.get("w2")?.error).toBeUndefined();
		expect(readFileSync(join(workspace, "allowed.txt"), "utf8")).toBe("ok");
		expect(systemPrompts[systemPrompts.length - 1]).not.toContain("Plan mode");

		await driver.dispose();
	});

	it("能力位 planMode 只在「门禁 + plan_update 工具」同时成立时为真", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("ok")]);
		const driver = new KeelAgentDriver(workspace, { transport, planModePolicy: hostPlanModePolicy });
		await driver.setModel("faux-plan/m1");

		expect(driver.getEngineCapabilities().planMode).toBe(false);
		driver.setInternalTools([hostTool("plan_update")]);
		await driver.sendPrompt("hello", undefined, sink());
		expect(driver.getEngineCapabilities().planMode).toBe(true);
		// 委派模式没有门禁：开关仍必须为假。
		expect(driver.getEngineCapabilities().delegateMode).toBe(false);

		await driver.dispose();
	});

	it("宿主没给策略就不装门禁：工具齐全也不点亮 planMode（宁可不给，也不假装只读）", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("ok")]);
		const driver = new KeelAgentDriver(workspace, { transport });
		await driver.setModel("faux-plan/m1");
		driver.setInternalTools([hostTool("plan_update")]);
		await driver.sendPrompt("hello", undefined, sink());

		expect(driver.getEngineCapabilities().planMode).toBe(false);
		// 开关也拨不动（没有门禁可拨），不会留下“开着但不管”的半开状态。
		driver.setPlanMode(true);
		expect(driver.getEngineCapabilities().planMode).toBe(false);

		await driver.dispose();
	});
});

describe("计划模式：宿主通道（每对话一份状态）", () => {
	let dir = "";
	let store: UniversalSessionStore;
	let outbox: ServerMessage[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "keel-plan-host-"));
		store = new UniversalSessionStore(dir);
		outbox = [];
	});

	afterEach(() => {
		// Windows 上刚写完的临时目录可能还被占用：重试，仍失败就算了（不掩盖真正的断言失败）。
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {}
	});

	it("setPlanMode 下发到该对话的驱动，并在快照里如实反映", async () => {
		const received: boolean[] = [];
		class PlanMockDriver extends MockAgentDriver {
			override setPlanMode(enabled: boolean): void {
				received.push(enabled);
			}
			override async sendPrompt(
				_prompt: string,
				_attachments: undefined,
				turnSink: Parameters<MockAgentDriver["sendPrompt"]>[2],
			): Promise<void> {
				turnSink.onTextDelta("ok");
				turnSink.onTurnComplete();
			}
		}

		const driver = new PlanMockDriver(dir);
		const session = new UniversalSession({
			clientId: "plan-mode-host",
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			send: (msg) => outbox.push(msg),
			store,
			driver,
			driverFactory: () => new PlanMockDriver(dir),
			lang: "zh",
		});

		await session.newChat();
		await session.prompt("hello");

		await session.setPlanMode(true);
		expect(received).toContain(true);
		expect(lastSnapshotState(outbox).planMode).toBe(true);

		await session.setPlanMode(false);
		expect(received).toContain(false);
		expect(lastSnapshotState(outbox).planMode).toBe(false);

		session.dispose();
	});
});
