/**
 * 跨引擎一致性验收 · 维度 1（工具清单）与维度 3（审批判据）。
 *
 * 为什么需要它：设计稿 §七 末尾要「一份同时跑 pi 与 keel 的 spec」，跑不过就是差距。这里先把
 * **不依赖 pi 进程**、却能捕捉真实分叉的两维落地——pi 侧读的是同一张契约表（`tool-catalog`，
 * pi 的 prompt render 也读它），keel 侧读的是**真实注册面**（起一个 PluginHost 再看 registry）。
 *
 * 断言的三件事：
 * 1. 名字：keel 真实注册的工具必须都能在「设置页可开关的名字集合」里找到，反之目录里声明为
 *    内建默认开启的工具也必须真的注册——否则用户看到开关、模型看不到工具（或反过来）。
 * 2. schema：每个工具的 parameters 非空且可序列化（同一份 schema 两边共用）。
 * 3. 描述：注册面文案与契约表一致（P47 的运行时证据，而非源码扫描）。
 *
 * 维度 3：审批判据只由「能力」决定，不由引擎决定——`isReadOnlyTool` 对 `fs:read` 放行，其余都
 * 要审批；宿主规则库的 `deny` 永远压过 `allow`（规则顺序不决定安全）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginHost, createToolRegistryPlugin, isReadOnlyTool, type ToolDef } from "../../keel-engine/src/index.js";
import { createKeelEngine } from "../../server/keel-engine/keel-engine.js";
import { ALL_AGENT_TOOL_ENTRIES, type AgentToolEntry } from "../../server/core/contracts/tool-catalog.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../../server/core/contracts/tool-descriptions.js";
import { createApprovalRuleDecider } from "../../server/approval-rule-decider.js";
import type { ApprovalRule } from "../../server/core/runtime/approval-rules.js";

let workspace = "";
const stubTransport = { stream: () => Promise.reject(new Error("no stream")) } as never;

afterEach(() => {
	if (workspace) rmSync(workspace, { recursive: true, force: true });
	workspace = "";
});

/** 用**生产装配计划**起 host：默认 profile 不含按宿主装配的插件（问卷/审批/子代理）。 */
async function keelRegistry(): Promise<{ host: PluginHost; tools: readonly ToolDef[] }> {
	workspace = mkdtempSync(join(tmpdir(), "engine-conformance-"));
	const { host } = await createKeelEngine(
		{
			cwd: workspace,
			transport: stubTransport,
			hostTools: () => [],
			approvals: { decide: () => ({ allow: true }), cancelAll: () => {} } as never,
			subagents: { callbacks: () => ({}) } as never,
			leases: { claim: () => null } as never,
			session: () => null,
			host: () => null,
			model: () => null,
			sink: () => null,
		},
		{
			planMode: false,
			delegateMode: false,
			transport: stubTransport,
			slots: { soul: () => "", planMode: () => "", delegateMode: () => "" },
		},
	);
	return { host, tools: host.get("tools").listAll() };
}

const catalogByName = new Map<string, AgentToolEntry>(ALL_AGENT_TOOL_ENTRIES.map((e) => [e.name, e]));

describe("engine conformance · tool surface", () => {
	it("every engine-registered tool is a name the settings page can reason about", async () => {
		const { host, tools } = await keelRegistry();
		try {
			expect(tools.length).toBeGreaterThan(0);
			const unknown = tools
				.map((t) => t.name)
				.filter((name) => !catalogByName.has(name) && !(name in BUILTIN_TOOL_DESCRIPTIONS));
			// 引擎内部工具（如 spawn_subagent）可以不在目录里，但必须登记在描述表（即可被解释）。
			expect(unknown).toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	it("keeps schema and description identical to the shared contract", async () => {
		const { host, tools } = await keelRegistry();
		try {
			for (const tool of tools) {
				// schema：必须有对象形状且可序列化（两边共用同一份，序列化结果就是比对键）。
				expect(tool.parameters).toMatchObject({ type: "object" });
				expect(() => JSON.stringify(tool.parameters)).not.toThrow();
				const declared = BUILTIN_TOOL_DESCRIPTIONS[tool.name as keyof typeof BUILTIN_TOOL_DESCRIPTIONS];
				if (declared) expect(tool.description).toBe(declared);
			}
		} finally {
			await host.dispose();
		}
	});

	it("never claims a catalog tool that the engine cannot actually expose", async () => {
		const { host, tools } = await keelRegistry();
		try {
			const registered = new Set(tools.map((t) => t.name));
			// 契约表里「内建且默认开启」的工具，引擎必须真的给出来（宿主工具走 ToolSource，不在此列）。
			const core = ALL_AGENT_TOOL_ENTRIES.filter((entry) => entry.defaultOn && entry.name in BUILTIN_TOOL_DESCRIPTIONS);
			expect(core.length).toBeGreaterThan(0);
			const missing = core.map((entry) => entry.name).filter((name) => !registered.has(name));
			// `spawn_subagent` 等按 profile 装配（默认 profile 不含子代理插件），属已知差异。
			expect(missing).toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	it("registers through the registry plugin, not a second table", async () => {
		const host = new PluginHost([createToolRegistryPlugin()]);
		await host.start();
		try {
			expect(host.get("tools").listAll()).toEqual([]);
		} finally {
			await host.dispose();
		}
	});
});

describe("engine conformance · approval criteria", () => {
	const tool = (capabilities: ToolDef["capabilities"]): Pick<ToolDef, "capabilities" | "readOnly"> => ({
		capabilities,
	});

	it("derives read-only from capabilities, so both engines ask the same questions", () => {
		expect(isReadOnlyTool(tool(["fs:read"]))).toBe(true);
		// 破坏性能力（写 / 执行 / 派生）必须问人：判据只有能力，没有工具名（引擎无关）。
		for (const cap of ["fs:write", "exec", "spawn"] as const) {
			expect(isReadOnlyTool(tool([cap]))).toBe(false);
			expect(isReadOnlyTool(tool(["fs:read", cap]))).toBe(false);
		}
		// 已知取舍：`net` 不算破坏性（网络读取类工具居多，计划模式下应可用）。
		// 有副作用的网络工具必须**同时**声明 `fs:write`/`exec`，否则会被自动放行。
		expect(isReadOnlyTool(tool(["net"]))).toBe(true);
		expect(isReadOnlyTool(tool(["net", "fs:write"]))).toBe(false);
		// 外部工具（MCP/宿主）没有能力声明时仍可显式 readOnly。
		expect(isReadOnlyTool({ readOnly: true })).toBe(true);
		expect(isReadOnlyTool({})).toBe(false);
	});

	it("lets deny win over allow regardless of rule order", () => {
		const rule = (action: "allow" | "deny", extra: Partial<ApprovalRule> = {}): ApprovalRule => ({
			id: `${action}-exec`,
			enabled: true,
			tools: [],
			field: "command",
			match: "regex",
			value: ".*",
			label: action,
			action,
			capabilities: ["exec"],
			...extra,
		});
		const rules: ApprovalRule[] = [rule("allow"), rule("deny", { id: "deny-exec", reason: "no shell in prod" })];
		const decide = createApprovalRuleDecider({ rules: () => rules, cwd: () => "/w" });
		expect(decide({ toolName: "bash", args: { command: "npm test" }, capabilities: ["exec"] })).toEqual({
			action: "deny",
			reason: "no shell in prod",
		});

		// 顺序反转，结论不变（安全不取决于表怎么写）。
		const flipped = createApprovalRuleDecider({ rules: () => [...rules].reverse(), cwd: () => "/w" });
		expect(flipped({ toolName: "bash", args: { command: "npm test" }, capabilities: ["exec"] })).toEqual({
			action: "deny",
			reason: "no shell in prod",
		});
	});

	it("returns null when nothing matches, so the engine still asks the user", () => {
		const decide = createApprovalRuleDecider({ rules: () => [], cwd: () => "/w" });
		expect(decide({ toolName: "bash", args: { command: "npm test" }, capabilities: ["exec"] })).toBeNull();
	});
});
