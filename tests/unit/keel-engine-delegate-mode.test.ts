/**
 * 委派（审查者）模式的门禁守卫：模式 = 门禁 + 提示词槽 + 工具，这里守「门禁」与「能力位」两条。
 *
 * 判定的产品语义在宿主（`server/delegate-bridge.ts` → `server/core/runtime/delegate-mode.ts`）；
 * 引擎只保证：开着就按理由拒、关着就纯直通、没有策略时既没有门禁也不点亮能力位。
 */
import { describe, expect, it } from "vitest";
import {
	createDelegateModeGate,
	createPlanModeGate,
	PluginHost,
	createFsToolsPlugin,
	createLocalBackendPlugin,
	createToolRegistryPlugin,
} from "../../keel-engine/src/index.js";
import { hostDelegatePolicy } from "../../server/delegate-bridge.js";
import { deriveKeelCapabilities } from "../../server/keel-engine/keel-capabilities.js";

describe("keel delegate mode gate", () => {
	async function hostWith(gate: ReturnType<typeof createDelegateModeGate>) {
		const host = new PluginHost([
			createToolRegistryPlugin(),
			createLocalBackendPlugin(process.cwd(), { pathGuard: () => true }),
			createFsToolsPlugin(),
			gate.plugin,
		]);
		await host.start();
		const registry = host.get("tools");
		const execute = (name: string, args: Record<string, unknown> = {}) =>
			registry.execute({ name, callId: `c-${name}`, args, sessionId: "s1", signal: new AbortController().signal });
		return { host, execute };
	}

	it("denies writes and exec while on, allows read-only work, and passes through when off", async () => {
		const gate = createDelegateModeGate({ denial: ({ toolName, args }) => hostDelegatePolicy.denial(toolName, args) });
		const { host, execute } = await hostWith(gate);
		try {
			// 关闭时纯直通：写盘照常执行（真正落盘用一个临时文件名即可，这里只看不是拒绝回包）。
			const offWrite = await execute("write", { path: ".delegate-mode-probe", content: "x" });
			expect(String((offWrite.content[0] as { text?: string }).text ?? "")).not.toContain("审查者模式");

			gate.setEnabled(true);
			const write = await execute("write", { path: ".delegate-mode-probe", content: "x" });
			expect(write.isError).toBe(true);
			expect(String((write.content[0] as { text?: string }).text)).toContain("审查者模式");

			// 只读工具仍然可用：审查者要能看 diff / 读文件。
			const read = await execute("read", { path: "package.json" });
			expect(read.isError).toBeFalsy();

			// 关掉立刻恢复，不需要重建 host。
			gate.setEnabled(false);
			const reenabled = await execute("write", { path: ".delegate-mode-probe", content: "x" });
			expect(String((reenabled.content[0] as { text?: string }).text ?? "")).not.toContain("审查者模式");
		} finally {
			await host.dispose();
		}
	});

	it("uses the same mechanism as plan mode but keeps its own plugin row id", () => {
		const delegate = createDelegateModeGate({ denial: () => null });
		const plan = createPlanModeGate({ denial: () => null });
		expect(delegate.plugin.id).toBe("delegate-gate");
		expect(plan.plugin.id).toBe("plan-gate");
		expect(delegate.plugin.requires).toEqual(plan.plugin.requires);
		expect(delegate.isEnabled()).toBe(false);
		delegate.setEnabled(true);
		expect(delegate.isEnabled()).toBe(true);
	});

	it("lights the delegateMode capability only when the host supplies a policy", () => {
		const without = deriveKeelCapabilities({ tools: ["read"], services: ["tools"] });
		expect(without.delegateMode).toBe(false);

		const withDelegate = deriveKeelCapabilities({ gates: ["delegate"], tools: ["read"], services: ["tools"] });
		expect(withDelegate.delegateMode).toBe(true);
		// 两个模式互不牵连：委派门禁不点亮计划模式。
		expect(withDelegate.planMode).toBe(false);
	});
});
