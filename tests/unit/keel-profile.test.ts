/**
 * Profile 装配的守卫：插件树长什么样是**契约**。
 *
 * 错一位的现实后果：门禁没插却点亮能力位（假开关）、宿主工具行被别的插件抢名字、
 * 宿主自带 transport 时引擎又装了一份（两条传输通道，模型调用分叉）。
 * 这里用假 hooks 直接断言装配结果，不必起真实会话。
 */
import { describe, expect, it } from "vitest";
import { resolveProfile, type PluginDef } from "../../keel-engine/src/index.js";
import { buildKeelProfile } from "../../server/keel-engine/keel-profile.js";
import type { HostToolSource } from "../../keel-engine/src/index.js";

const hostToolSource: HostToolSource = {
	plugin: { id: "host-tools", provides: [], apply: () => {} } as unknown as PluginDef,
	sync: () => {},
};

const gate = (id: string) => ({
	plugin: { id, requires: ["tools"], apply: () => {} } as unknown as PluginDef,
	setEnabled: () => {},
	isEnabled: () => false,
});

function build(overrides: Partial<Parameters<typeof buildKeelProfile>[0]> = {}) {
	return buildKeelProfile({
		cwd: "/repo",
		pathGuard: () => true,
		hostTransport: false,
		planGate: null,
		delegateGate: null,
		hostToolSource,
		hooks: {
			onPromoteTools: () => {},
			subagent: { getHost: () => ({}) as never, getModel: () => ({ provider: "x", id: "y" }) },
			decideApproval: () => "allow",
			askUser: async () => ({ answers: {}, cancelled: true }),
		},
		...overrides,
	});
}

const rowIds = (built: ReturnType<typeof build>) =>
	resolveProfile(built.base, built.patches)
		.rows.filter((row) => row.enabled)
		.map((row) => row.id);

describe("keel profile composition", () => {
	it("always includes the seven built-ins plus the driver's row", () => {
		const built = build();
		const ids = rowIds(built);
		expect(ids).toEqual(
			expect.arrayContaining([
				"transport-pi-ai",
				"core-tools",
				"core-prompt-composer",
				"core-compactor",
				"exec-backend",
				"plugin-fs-tools",
				"plugin-shell-tool",
				"plugin-tool-search",
				"plugin-codemode",
				"host-tools",
				"plugin-subagent",
				"plugin-approval",
				"plugin-ask-user",
			]),
		);
		// 行 id 不能重复：重复 = 插件树里两个同 id 行，`host.dump()` 与设置页都会显示错。
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("drops the engine transport when the host brings its own", () => {
		const withHost = rowIds(build({ hostTransport: true }));
		expect(withHost).not.toContain("transport-pi-ai");
		// 宿主自带 transport 时必须由调用方 preProvide，否则启动会报缺服务——这是有意的 fail-fast。
		expect(rowIds(build())).toContain("transport-pi-ai");
	});

	it("installs mode gates only when the host supplies a policy", () => {
		expect(rowIds(build())).not.toContain("plan-gate");
		expect(rowIds(build())).not.toContain("delegate-gate");

		const withGates = rowIds(build({ planGate: gate("plan-gate"), delegateGate: gate("delegate-gate") }));
		expect(withGates).toContain("plan-gate");
		expect(withGates).toContain("delegate-gate");
		// 门禁紧跟工具源：两者都靠 `tools` 服务，顺序只影响调试可读性，但保持稳定。
		const indexOf = (id: string) => withGates.indexOf(id);
		expect(indexOf("host-tools")).toBeLessThan(indexOf("plan-gate"));
		expect(indexOf("plan-gate")).toBeLessThan(indexOf("delegate-gate"));
		expect(indexOf("delegate-gate")).toBeLessThan(indexOf("plugin-subagent"));
	});
});
