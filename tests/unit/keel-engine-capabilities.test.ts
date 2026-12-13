/**
 * 能力位守卫（不变量 3）：keel 的每个能力位都必须是「注册面 + 结构性事实」的纯投影。
 *
 * 为什么需要这条守卫：`DEFAULT_KEEL_CAPABILITIES` 曾把 `planMode` / `delegateMode` / `presentFiles`
 * 写成 true，而对应工具与门禁根本不在——设置页开关点得下去，跑起来什么也不发生。现在反向钉死：
 * 1. 判据表穷尽协议里的每个位（加位不写判据就编译不过，本测试再钉一次运行时名单）；
 * 2. 仓库里不许再出现第二张 keel 能力表（源码扫描）；
 * 3. 缺工具 / 缺门禁时能力位必须自己塌下去（负向用例）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import { hostPlanModePolicy } from "../../server/plan-mode-bridge.js";
import { deriveKeelCapabilities, keelFallbackCapabilities } from "../../server/keel-engine/keel-capabilities.js";
import {
	ENGINE_CAPABILITY_NAMES,
	deriveEngineCapabilities,
	type EngineCapabilitySurface,
} from "../../server/engine-capabilities.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { InternalMcpToolDef } from "../../server/universal/internal-mcp.js";

const EMPTY_SURFACE: EngineCapabilitySurface = {
	tools: [],
	services: [],
	backends: ["local"],
	gates: [],
	promptReferences: false,
	switchableCwd: false,
	transcriptFork: false,
	ephemeralSessions: false,
	deliveryModes: [],
};

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sourceFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

function hostTool(name: string): InternalMcpToolDef {
	return {
		name,
		description: name,
		inputSchema: { type: "object", properties: {} },
		execute: async () => ({ output: "ok" }),
	};
}

describe("能力位只由注册推导（不变量 3）", () => {
	it("判据表覆盖协议里的每个能力位，且没有多余项", () => {
		const protocolKeys = [
			"remoteSsh",
			"sandboxes",
			"workspaceRoots",
			"conversationRef",
			"pageRef",
			"presentFiles",
			"planMode",
			"delegateMode",
			"subagents",
			"toolPromptOverride",
			"lazyTools",
			"softCap",
			"treeFork",
			"messageEdit",
			"steer",
			"ephemeralChat",
		].sort();
		expect([...ENGINE_CAPABILITY_NAMES].sort()).toEqual(protocolKeys);
		const derived = deriveEngineCapabilities(EMPTY_SURFACE);
		expect(Object.keys(derived).sort()).toEqual(protocolKeys);
	});

	it("每个位都是布尔：空能力面下全部为假（不会漏键变成 undefined）", () => {
		const derived = deriveEngineCapabilities(EMPTY_SURFACE);
		for (const [key, value] of Object.entries(derived)) {
			expect(typeof value, `${key} 应为布尔`).toBe("boolean");
			expect(value, `${key} 在空能力面下应为假`).toBe(false);
		}
	});

	it("工具决定工具类能力位：present_files / tool_search / spawn_subagent", () => {
		const caps = deriveEngineCapabilities({
			...EMPTY_SURFACE,
			tools: ["present_files", "tool_search", "spawn_subagent"],
		});
		expect(caps.presentFiles).toBe(true);
		expect(caps.lazyTools).toBe(true);
		expect(caps.subagents).toBe(true);
	});

	it("宿主引用走提示词通道：与工具无关", () => {
		const caps = deriveEngineCapabilities({ ...EMPTY_SURFACE, promptReferences: true });
		expect(caps.pageRef).toBe(true);
		expect(caps.conversationRef).toBe(true);
		expect(caps.presentFiles).toBe(false);
	});

	it("服务决定上下文类能力位：compactor → softCap、promptComposer → toolPromptOverride", () => {
		const caps = deriveEngineCapabilities({ ...EMPTY_SURFACE, services: ["compactor", "promptComposer"] });
		expect(caps.softCap).toBe(true);
		expect(caps.toolPromptOverride).toBe(true);
	});

	it("执行载体决定远程类能力位：只有 ssh / sandbox 载体才为真", () => {
		expect(deriveEngineCapabilities(EMPTY_SURFACE).remoteSsh).toBe(false);
		expect(deriveEngineCapabilities({ ...EMPTY_SURFACE, backends: ["local", "ssh"] }).remoteSsh).toBe(true);
		expect(deriveEngineCapabilities({ ...EMPTY_SURFACE, backends: ["local", "sandbox"] }).sandboxes).toBe(true);
	});

	it("计划/委派模式要「工具 + 写门禁」同时成立：只有工具时不算数", () => {
		expect(deriveEngineCapabilities({ ...EMPTY_SURFACE, tools: ["plan_update"] }).planMode).toBe(false);
		expect(deriveEngineCapabilities({ ...EMPTY_SURFACE, gates: ["plan"] }).planMode).toBe(false);
		const full = deriveEngineCapabilities({ ...EMPTY_SURFACE, tools: ["plan_update"], gates: ["plan", "delegate"] });
		expect(full.planMode).toBe(true);
		expect(full.delegateMode).toBe(true);
	});

	it("keel 的结构性事实只点亮结构性能力位", () => {
		const caps = deriveKeelCapabilities({ tools: [], services: [] });
		expect(caps).toMatchObject({
			treeFork: true,
			messageEdit: true,
			workspaceRoots: true,
			steer: true,
			ephemeralChat: true,
			pageRef: true,
			conversationRef: true,
			remoteSsh: false,
			sandboxes: false,
			// 计划门禁已装（gates: ["plan"]），但没有 plan_update 工具就还是假；
			// 委派门禁还不存在，开关必须为假。
			planMode: false,
			delegateMode: false,
		});
	});

	it("无席位时的保守答复不会点亮工具 / 服务类能力位", () => {
		const caps = keelFallbackCapabilities();
		expect(caps.presentFiles).toBe(false);
		expect(caps.softCap).toBe(false);
		expect(caps.lazyTools).toBe(false);
		expect(caps.steer).toBe(true);
	});
});

describe("keel 不再有手写能力表", () => {
	const root = resolve(__dirname, "../..");

	it("DEFAULT_KEEL_CAPABILITIES 已在全仓消失", () => {
		const offenders = [
			...sourceFiles(join(root, "server")),
			...sourceFiles(join(root, "server/core/runtime")),
			...sourceFiles(join(root, "web/src")),
		].filter((file) => readFileSync(file, "utf8").includes("DEFAULT_KEEL_CAPABILITIES"));
		expect(offenders.map((f) => f.slice(root.length + 1))).toEqual([]);
	});

	it("keel 宿主适配层不写字面能力位（只能走推导）", () => {
		const literal =
			/\b(remoteSsh|sandboxes|workspaceRoots|conversationRef|pageRef|presentFiles|planMode|delegateMode|subagents|toolPromptOverride|lazyTools|softCap|treeFork|messageEdit|steer|ephemeralChat)\s*:\s*(true|false)\b/;
		const offenders = sourceFiles(join(root, "server/keel-engine")).filter((file) => {
			// 驱动里 `inProcessTools: true` / `supportsSubagents:` 之类是 AgentCapabilities，不是能力位表；
			// 这里只抓「能力位 = 字面布尔」，而能力位名与 AgentCapabilities 名并不重合（除 supports* 前缀）。
			return literal.test(readFileSync(file, "utf8"));
		});
		expect(
			offenders.map((f) => f.slice(root.length + 1)),
			"能力位必须从 deriveKeelCapabilities() 推导，不要在适配层写字面 true/false",
		).toEqual([]);
	});
});

describe("驱动侧投影：能力位随注册表变化", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-caps-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function sink(): AgentEventSink {
		return {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (err) => {
				throw new Error(String(err));
			},
		};
	}

	it("host 未启动：服务类能力位为真、工具类为假；首轮拿到宿主工具后翻真", async () => {
		const faux = fauxProvider({ provider: "faux-caps", models: [{ id: "m1", name: "Faux Caps" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("ok")]);

		const driver = new KeelAgentDriver(workspace, {
			transport: new PiAiTransport({ models }),
			planModePolicy: hostPlanModePolicy,
		});
		await driver.setModel("faux-caps/m1");

		const before = driver.getEngineCapabilities();
		expect(before.softCap).toBe(true); // compactor 在默认 Profile 里
		expect(before.lazyTools).toBe(false); // 工具还没注册
		expect(before.presentFiles).toBe(false);
		expect(before.planMode).toBe(false);
		expect(before.steer).toBe(true);
		expect(driver.capabilities.supportsSubagents).toBe(false);

		driver.setInternalTools([hostTool("present_files"), hostTool("conversation"), hostTool("plan_update")]);
		await driver.sendPrompt("hi", undefined, sink());

		const after = driver.getEngineCapabilities();
		expect(after.presentFiles).toBe(true);
		expect(after.subagents).toBe(true); // spawn_subagent（原生）
		expect(after.lazyTools).toBe(true); // tool_search 已注册
		// 工具 + 写门禁（gates: ["plan"]）都齐了：计划模式这时才允许点亮。
		expect(after.planMode).toBe(true);
		expect(driver.capabilities.supportsSubagents).toBe(true);

		await driver.dispose();
	});
});
