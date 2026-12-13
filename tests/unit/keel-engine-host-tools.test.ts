/**
 * 宿主工具通道守卫（进程内 `ToolSource`）：宿主内置工具必须真的进得去 keel 会话，
 * 且重名/撤下两种边界都 fail-closed。
 *
 * 为什么这条守卫必须存在：`server/universal/internal-mcp.ts` 的排除名单只服务 HTTP MCP 通道，
 * keel 申明 `mcpTransport: "none"` 后曾**静默**少掉整批宿主工具（计划 / present_files / 工作树…），
 * 而能力位照样写着 true。这里把「少一层能力」变成红灯。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver, type KeelRuntimeSettings } from "../../server/keel-engine/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { InternalMcpToolDef } from "../../server/universal/internal-mcp.js";

describe("keel-engine 宿主工具通道（进程内 ToolSource）", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-host-tools-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxTransport() {
		const faux = fauxProvider({ provider: "faux-host", models: [{ id: "m1", name: "Faux Host" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, transport: new PiAiTransport({ models }) };
	}

	function planUpdateTool(seen: Array<Record<string, unknown>>): InternalMcpToolDef {
		return {
			name: "plan_update",
			description: "Update the conversation plan",
			inputSchema: {
				type: "object",
				properties: { steps: { type: "array", items: { type: "object" } } },
				required: ["steps"],
			},
			async execute(args) {
				seen.push(args);
				return { output: "plan saved" };
			},
		};
	}

	function recordingSink(toolEnds: Map<string, { output?: string; error?: string }>): AgentEventSink {
		return {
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
	}

	it("把宿主内置工具装进 ToolRegistry 并在回合里真的执行", async () => {
		const { faux, transport } = createFauxTransport();
		const seen: Array<Record<string, unknown>> = [];
		const toolEnds = new Map<string, { output?: string; error?: string }>();

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("plan_update", { steps: [{ id: "s1", content: "do" }] }, { id: "p1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("plan recorded"),
		]);

		const driver = new KeelAgentDriver(workspace, { transport });
		// 第一轮之前投递：host 还没启动，必须靠 ToolSource 启动时重读，不能丢。
		driver.setInternalTools([planUpdateTool(seen)]);
		await driver.setModel("faux-host/m1");
		await driver.sendPrompt("make a plan", undefined, recordingSink(toolEnds));

		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ steps: [{ id: "s1", content: "do" }] });
		expect(toolEnds.get("p1")?.output).toBe("plan saved");
		expect(driver.getPromptPreview().toolsSchema).toContain("plan_update");

		await driver.dispose();
	});

	it("与引擎原生工具重名时不覆盖原生实现（也不抛重名错）", async () => {
		const { faux, transport } = createFauxTransport();
		const seen: Array<Record<string, unknown>> = [];
		faux.setResponses([fauxAssistantMessage("ok")]);

		const driver = new KeelAgentDriver(workspace, { transport });
		driver.setInternalTools([
			// 宿主桥不会下发 read（`INTERNAL_MCP_EXCLUDED_TOOLS`），这里刻意撞一次验证兜底。
			{ ...planUpdateTool(seen), name: "read", description: "HOST READ MUST NOT WIN" },
			planUpdateTool(seen),
		]);
		await driver.setModel("faux-host/m1");
		await driver.sendPrompt("hello", undefined, recordingSink(new Map()));

		const schema = driver.getPromptPreview().toolsSchema;
		expect(schema).not.toContain("HOST READ MUST NOT WIN");
		expect(schema).toContain("plan_update");

		await driver.dispose();
	});

	it("setInternalTools(null) 撤下工具后调用它得到「工具不存在」而不是崩溃", async () => {
		const { faux, transport } = createFauxTransport();
		const seen: Array<Record<string, unknown>> = [];
		const toolEnds = new Map<string, { output?: string; error?: string }>();
		faux.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage([fauxToolCall("plan_update", { steps: [] }, { id: "p2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("second"),
		]);

		const driver = new KeelAgentDriver(workspace, { transport });
		driver.setInternalTools([planUpdateTool(seen)]);
		await driver.setModel("faux-host/m1");
		await driver.sendPrompt("first", undefined, recordingSink(toolEnds));

		driver.setInternalTools(null);
		await driver.sendPrompt("second", undefined, recordingSink(toolEnds));

		expect(seen).toHaveLength(0);
		expect(toolEnds.get("p2")?.error).toContain("not found");
		expect(driver.getPromptPreview().toolsSchema).not.toContain("plan_update");

		await driver.dispose();
	});

	it("宿主工具只受工具桥一道门：disabledAgentTools 不再二次筛掉它", async () => {
		const { faux, transport } = createFauxTransport();
		const seen: Array<Record<string, unknown>> = [];
		faux.setResponses([fauxAssistantMessage("ok")]);

		const settings: KeelRuntimeSettings = { disabledAgentTools: ["plan_update"] };
		const driver = new KeelAgentDriver(workspace, { transport, getSettings: () => settings });
		driver.setInternalTools([planUpdateTool(seen)]);
		await driver.setModel("faux-host/m1");
		await driver.sendPrompt("hello", undefined, recordingSink(new Map()));

		// 上游（UniversalSession 工具桥）已按同一份配置筛过；引擎侧再筛就是第二道门（谎的来源）。
		expect(driver.getPromptPreview().toolsSchema).toContain("plan_update");

		await driver.dispose();
	});

	it("引擎原生工具仍受 disabledAgentTools 管（一道门不等于不设门）", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("ok")]);

		const settings: KeelRuntimeSettings = { disabledAgentTools: ["bash"] };
		const driver = new KeelAgentDriver(workspace, { transport, getSettings: () => settings });
		driver.setInternalTools([planUpdateTool([])]);
		await driver.setModel("faux-host/m1");
		await driver.sendPrompt("hello", undefined, recordingSink(new Map()));

		const schema = driver.getPromptPreview().toolsSchema;
		expect(schema).not.toContain("bash");
		expect(schema).toContain("plan_update");

		await driver.dispose();
	});
});
