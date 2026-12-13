/**
 * 会话创建与工具策略的守卫：**引擎侧只筛原生工具**。
 *
 * 这条不变量以前只写在注释里：宿主工具的上游已经按同一份配置筛过一次，引擎侧再筛一次就会
 * 出现「设置页开着、引擎里关掉」的谎。现在它是一条可执行断言，外加策略组装的形状检查。
 */
import { describe, expect, it } from "vitest";
import { buildToolPolicy, resolveDisabledTools } from "../../server/keel-engine/keel-session.js";

describe("keel session policy", () => {
	it("never disables host tools (upstream already filtered them)", () => {
		const disabled = resolveDisabledTools({
			settings: { disabledAgentTools: ["bash", "read"], disabledPluginTools: ["plugin_x"] },
			hostToolNames: ["read"],
			extraDisabled: ["write", "read"],
		});
		// `read` 是宿主工具：即使三处都列了，引擎侧也必须放行。
		expect(disabled.sort()).toEqual(["bash", "plugin_x", "write"]);
	});

	it("dedupes the three sources and keeps empty settings empty", () => {
		expect(
			resolveDisabledTools({
				settings: { disabledAgentTools: ["a", "a"], disabledPluginTools: ["a", "b"] },
				hostToolNames: [],
				extraDisabled: ["b"],
			}).sort(),
		).toEqual(["a", "b"]);
		expect(resolveDisabledTools({ settings: {}, hostToolNames: ["x"] })).toEqual([]);
	});

	it("builds the policy only with the keys that apply", () => {
		// 没有任何策略：空对象（而不是一堆 `undefined`/`false` 键）。
		expect(buildToolPolicy({ settings: {}, disabled: [] })).toEqual({});

		const policy = buildToolPolicy({
			settings: { toolLazyLoading: true, toolOnDemandTools: ["tool_search", "bash"], codemodeMode: "only" },
			disabled: ["bash"],
		});
		expect(policy).toEqual({ disabled: ["bash"], onDemand: ["tool_search", "bash"], codemodeOnly: true });

		// 未开延迟加载时，按需名单不进策略（否则未激活的工具会被当成"隐藏"）。
		expect(buildToolPolicy({ settings: { toolOnDemandTools: ["x"] }, disabled: [] })).toEqual({});
	});
});
