/**
 * host 启动装配的守卫：顺序与槽位都是契约。
 *
 * 两条容易写错、且错了不报错的顺序：
 * 1. 门禁状态要在 host 上线时补上（host 可能比开关晚建）——晚一步，首批工具调用就不被拦；
 * 2. 提示词槽要在 composer 就绪后挂——漏挂的后果是"模式开着，提示词里没有那一段"。
 */
import { describe, expect, it, vi } from "vitest";
import {
	createPromptComposerPlugin,
	createToolRegistryPlugin,
	type ModeGate,
	type ModelTransport,
	type PluginDef,
} from "../../keel-engine/src/index.js";
import { startKeelHost } from "../../server/keel-engine/keel-host.js";

const gate = (id: string): ModeGate & { set: ReturnType<typeof vi.fn> } => {
	const set = vi.fn();
	return {
		plugin: { id, requires: ["tools"], apply: () => {} } as unknown as PluginDef,
		setEnabled: set,
		isEnabled: () => false,
		set,
	};
};

const stubTransport = { stream: vi.fn() } as unknown as ModelTransport;

describe("keel host startup", () => {
	it("pre-provides the host transport, applies gate states, and mounts the three slots", async () => {
		const planGate = gate("plan-gate");
		const delegateGate = gate("delegate-gate");
		const host = await startKeelHost({
			base: [createToolRegistryPlugin(), createPromptComposerPlugin("base soul")],
			patches: [],
			transport: stubTransport,
			planGate,
			delegateGate,
			enabled: { planMode: true, delegateMode: false },
			slots: {
				soul: () => "SOUL TEXT",
				planMode: () => "PLAN TEXT",
				delegateMode: () => "",
			},
		});
		try {
			// 宿主 transport 就是引擎用的那一份（没有第二条通道）。
			expect(host.get("transport")).toBe(stubTransport);
			// 门禁状态在上线时就补上了：计划模式开着、委派模式关着。
			expect(planGate.set).toHaveBeenCalledWith(true);
			expect(delegateGate.set).toHaveBeenCalledWith(false);

			const prompt = host.get("promptComposer").compose({ sessionId: "s1", toolGuidelines: [] });
			expect(prompt).toContain("SOUL TEXT");
			expect(prompt).toContain("PLAN TEXT");
			// 关闭的模式不产生段落（槽位存在但渲染为空）。
			expect(prompt).not.toContain("DELEGATE");
		} finally {
			await host.dispose();
		}
	});

	it("works without gates or a host transport", async () => {
		const host = await startKeelHost({
			base: [createPromptComposerPlugin("base soul")],
			patches: [],
			planGate: null,
			delegateGate: null,
			enabled: { planMode: false, delegateMode: false },
			slots: { soul: () => "ONLY SOUL", planMode: () => "", delegateMode: () => "DELEGATE TEXT" },
		});
		try {
			const prompt = host.get("promptComposer").compose({ sessionId: "s1", toolGuidelines: [] });
			expect(prompt).toContain("ONLY SOUL");
			expect(prompt).toContain("DELEGATE TEXT");
			expect(host.tryGet("transport")).toBeUndefined();
		} finally {
			await host.dispose();
		}
	});
});
