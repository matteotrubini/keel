/**
 * 不变量「权限按能力 × 资源建模」的守卫：内建工具必须声明 `capabilities`，只读判定只有一个实现。
 *
 * 为什么值得守：`readOnly` 是手写布尔，写错了只影响计划模式的工具面——没人会注意到少了一个编辑工具，
 * 或者更糟，多了一个能写盘的工具。能力声明是可枚举的结构事实，改声明才能改行为。
 */
import { describe, expect, it } from "vitest";
import {
	createApprovalPlugin,
	createFsToolsPlugin,
	createLocalBackendPlugin,
	createShellToolPlugin,
	createToolRegistryPlugin,
	isReadOnlyTool,
	PluginHost,
	type ToolCapability,
	type ToolDef,
} from "../../keel-engine/src/index.js";

/** 只装工具面需要的最小脚手架：注册表 + 本地后端 + 文件/终端工具（不牵扯模型传输）。 */
function toolHost(): PluginHost {
	return new PluginHost([
		createToolRegistryPlugin(),
		createLocalBackendPlugin(process.cwd(), { pathGuard: () => true }),
		createFsToolsPlugin(),
		createShellToolPlugin(),
	]);
}

describe("keel-engine tool capabilities", () => {
	it("derives read-only from capabilities, ignoring mutating ones only", () => {
		const tool = (capabilities?: readonly ToolCapability[], readOnly?: boolean): ToolDef => ({
			name: "t",
			description: "d",
			parameters: {},
			...(capabilities ? { capabilities } : {}),
			...(readOnly === undefined ? {} : { readOnly }),
			execute: async () => ({ content: [] }),
		});

		expect(isReadOnlyTool(tool(["fs:read"]))).toBe(true);
		expect(isReadOnlyTool(tool(["fs:read", "net"]))).toBe(true);
		expect(isReadOnlyTool(tool([]))).toBe(true);
		expect(isReadOnlyTool(tool(["fs:write"]))).toBe(false);
		expect(isReadOnlyTool(tool(["exec"]))).toBe(false);
		expect(isReadOnlyTool(tool(["spawn"]))).toBe(false);
		// 外部工具没有能力声明时退回它自己的 readOnly（MCP 服务端自述）。
		expect(isReadOnlyTool(tool(undefined, true))).toBe(true);
		expect(isReadOnlyTool(tool(undefined, false))).toBe(false);
		expect(isReadOnlyTool(tool(undefined, undefined))).toBe(false);
		// 能力声明优先：外部声明说只读，但声明了写能力 → 仍按能力算。
		expect(isReadOnlyTool(tool(["fs:write"], true))).toBe(false);
	});

	it("requires every built-in tool to declare capabilities consistent with its own readOnly flag", async () => {
		const host = toolHost();
		await host.start();
		try {
			const tools = host.get("tools").listAll();
			expect(tools.length).toBeGreaterThan(5);
			const builtIn = tools;
			// readOnly 是外部工具的字段：内建工具一律用能力声明，避免两处说法打架。
			expect(builtIn.filter((tool) => tool.readOnly !== undefined).map((tool) => tool.name)).toEqual([]);
			const undeclared = builtIn.filter((tool) => !tool.capabilities).map((tool) => tool.name);
			expect(undeclared, "内建工具必须声明 capabilities（外部工具用 readOnly）").toEqual([]);
			const inconsistent = builtIn
				.filter((tool) => tool.readOnly !== undefined && tool.readOnly !== isReadOnlyTool(tool))
				.map((tool) => tool.name);
			expect(inconsistent, "readOnly 与 capabilities 必须一致（两处说法不能打架）").toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	it("gates approvals by capability: read tools run free, write tools ask", async () => {
		const asked: string[] = [];
		const host = new PluginHost([
			createToolRegistryPlugin(),
			createLocalBackendPlugin(process.cwd(), { pathGuard: () => true }),
			createFsToolsPlugin(),
			createApprovalPlugin({
				decide: (call) => {
					asked.push(call.tool.name);
					return { allow: false, reason: "test: no approval" };
				},
			}),
		]);
		await host.start();
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const base = { callId: "c1", sessionId: "s1", signal };
			// 只读工具不该触发审批：即便 decide 一律拒绝，read 也必须跑过去。
			const readResult = await registry.execute({ ...base, name: "read", args: { path: "AGENTS.md" } });
			expect(asked).toEqual([]);
			expect(readResult.isError).toBeFalsy();

			// 写工具必须先问；策略拒绝时得到 isError 回包，而不是静默执行。
			const writeResult = await registry.execute({
				...base,
				callId: "c2",
				name: "write",
				args: { path: "x.txt", content: "y" },
			});
			expect(asked).toEqual(["write"]);
			expect(writeResult.isError).toBe(true);
			expect(writeResult.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("denied") });
		} finally {
			await host.dispose();
		}
	});

	it("filters plan-mode (readOnlyOnly) by capability, not by hand-written flags", async () => {
		const host = toolHost();
		await host.start();
		try {
			const registry = host.get("tools");
			const active = registry.resolveActive({ readOnlyOnly: true });
			const names = active.tools.map((tool) => tool.name);

			expect(names).toContain("read");
			expect(names).toContain("grep");
			expect(names).not.toContain("write");
			expect(names).not.toContain("edit");
			expect(names).not.toContain("bash");

			// 幂等：全量 resolve 出的写类工具在只读模式下被剔除，剩余集合的每个成员都真的只读。
			const all = registry.resolveActive({}).tools;
			expect(all.length).toBeGreaterThan(active.tools.length);
			expect(active.tools.every(isReadOnlyTool)).toBe(true);
		} finally {
			await host.dispose();
		}
	});
});
