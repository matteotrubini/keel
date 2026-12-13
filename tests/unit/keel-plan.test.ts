/**
 * 装配计划的守卫：**工具源覆盖两条来路**、**门禁只在宿主给了策略时出现**。
 *
 * 为什么值得守：计划是 host 启动与"host 未起时的能力面"共用的同一份；工具源漏掉一条来路，
 * 症状是"插件工具在首轮可用、第二轮消失"；门禁无条件创建，症状是"宿主没配策略却拦住写操作"。
 */
import { describe, expect, it } from "vitest";
import { PluginHost } from "../../keel-engine/src/index.js";
import { buildKeelPlan } from "../../server/keel-engine/keel-plan.js";
import { startKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { collectHostToolEntries } from "../../server/keel-engine/keel-host-tools.js";

/** 装配入口要求的运行时参数：这些测试只关心装配结果，所以门禁全关、槽位全空。 */
const quiet = {
	planMode: false,
	delegateMode: false,
	slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
};

const noop = { decide: () => ({ allow: true }) as const, cancelAll() {} };
const noopSubagents = { callbacks: () => ({}) } as never;
const leases = { claim: () => null } as never;

function baseCtx(overrides: Record<string, unknown> = {}) {
	return {
		cwd: process.cwd(),
		hostTools: () => [],
		approvals: noop as never,
		subagents: noopSubagents,
		leases,
		session: () => null,
		host: () => null,
		model: () => null,
		sink: () => null,
		...overrides,
	} as Parameters<typeof buildKeelPlan>[0];
}

describe("keel plan", () => {
	it("creates no gates when the host supplied no policy", () => {
		const plan = buildKeelPlan(baseCtx());
		expect(plan.planGate).toBeNull();
		expect(plan.delegateGate).toBeNull();
		expect(plan.base.length).toBeGreaterThan(0);
	});

	it("creates one gate per configured policy", () => {
		const plan = buildKeelPlan(
			baseCtx({
				planModePolicy: { denial: () => null, prompt: () => "" },
				delegateModePolicy: { denial: () => null, prompt: () => "" },
			}),
		);
		expect(plan.planGate).not.toBeNull();
		expect(plan.delegateGate).not.toBeNull();
	});

	it("serves both tool sources through one lazy host tool source", () => {
		let reads = 0;
		const plan = buildKeelPlan(
			baseCtx({
				hostTools: () => [
					{
						name: "host_tool",
						description: "",
						inputSchema: { type: "object" },
						execute: async () => ({ output: "x" }),
					},
				],
				externalTools: () => {
					reads += 1;
					return [
						{ name: "plugin_tool", description: "from plugin", namespace: { name: "mcp__demo" }, execute: () => "ok" },
					];
				},
			}),
		);
		// 工具源是惰性的：构造计划时不该去问宿主工具（插件可能还没起来）。
		expect(reads).toBe(0);
		expect(plan.hostToolSource).toBeTruthy();
	});

	it("derives default exposure from the namespace and keeps host tools in the host namespace", () => {
		const entries = collectHostToolEntries({
			external: [
				{ name: "mcp_tool", description: "d", namespace: { name: "mcp__demo" }, execute: () => "ok" },
				{ name: "plugin_tool", description: "d", pluginId: "p1", execute: () => "ok" },
			],
			internal: [
				{ name: "host_tool", description: "", inputSchema: { type: "object" }, execute: async () => ({ output: "x" }) },
			],
		});
		// MCP 命名空间默认进 codemode；插件工具直接声明；宿主内置工具落在 host 命名空间。
		expect(entries.find((e) => e.name === "mcp_tool")?.exposure).toBe("codemode");
		expect(entries.find((e) => e.name === "plugin_tool")?.exposure).toBe("direct");
		expect(entries.find((e) => e.name === "plugin_tool")?.namespace).toBe("plugin__p1");
		expect(entries.find((e) => e.name === "host_tool")?.namespace).toBe("host");
	});

	it("prefers external tools over internal ones with the same name", () => {
		const entries = collectHostToolEntries({
			external: [{ name: "dup", description: "external", execute: () => "ext" }],
			internal: [
				{
					name: "dup",
					description: "internal",
					inputSchema: { type: "object" },
					execute: async () => ({ output: "int" }),
				},
			],
		});
		expect(entries.map((entry) => entry.description)).toEqual(["external", "internal"]);
	});

	it("wires the plan into a real profile (patches apply, plugin tree is inspectable)", async () => {
		const { host } = await startKeelEngine(buildKeelPlan(baseCtx()), quiet);
		const dump = host.dump();
		expect(dump.plugins.length).toBeGreaterThan(0);
		// 门禁插件只在有策略时进 profile：没配置就不该在树里。
		const ids = dump.plugins.map((row) => row.id);
		expect(ids).not.toContain("plugin-plan-gate");
		await host.dispose();
	});
});
