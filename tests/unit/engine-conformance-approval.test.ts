/**
 * 跨引擎一致性验收 · 维度 4（审批**端到端**）：规则在真实 keel 会话里到底拦不拦。
 *
 * 为什么还要这一层：`engine-conformance.test.ts` 只证明判据函数是对的（能力推导只读、deny 压过 allow）。
 * 但"规则命中后是否真的跳过弹窗""只读工具是否真的不问人"是**接线**问题——接线断了，函数全绿、
 * 用户在界面上仍被弹窗轰炸，或者相反：被静默放行。
 *
 * 三条断言：
 * 1. deny 规则 → 工具调用失败且**不弹窗**；
 * 2. allow 规则 → 工具真的执行且不弹窗；
 * 3. 没有规则 → 弹窗（并可按拒绝），只读工具永不弹窗。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { PiAiTransport } from "../../keel-engine/src/index.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ApprovalRule } from "../../server/core/runtime/approval-rules.js";

let workspace = "";

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "engine-conformance-approval-"));
});
afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

function fauxTransport() {
	const faux = fauxProvider({ provider: "faux-appr", models: [{ id: "m1", name: "Faux Approval" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, transport: new PiAiTransport({ models }) };
}

const rule = (action: "allow" | "deny", capabilities: string[], extra: Partial<ApprovalRule> = {}): ApprovalRule => ({
	id: `${action}-${capabilities.join("+")}`,
	enabled: true,
	tools: [],
	field: "command",
	match: "regex",
	value: ".*",
	label: action,
	action,
	capabilities: [...capabilities],
	...extra,
});

/** 跑一轮，收集：是否弹窗、工具结果、写盘结果。 */
async function runTurn(options: {
	rules: ApprovalRule[];
	toolCall: { name: string; args: Record<string, unknown>; id: string };
	answer?: "approve" | "deny";
}) {
	const { faux, transport } = fauxTransport();
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall(options.toolCall.name, options.toolCall.args as never, { id: options.toolCall.id })],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("done"),
	]);
	const driver = new KeelAgentDriver(workspace, {
		dataDir: workspace,
		transport,
		approvalDecider: (call) => {
			const rules = options.rules;
			if (rules.length === 0) return null;
			// 用宿主同一个适配器的语义：能力命中 + deny 优先。
			const caps: readonly string[] = call.tool.capabilities ?? [];
			const hit = rules.filter((r) => (r.capabilities ?? []).some((c) => caps.includes(c)));
			const deny = hit.find((r) => r.action === "deny");
			if (deny) return { action: "deny", reason: deny.reason ?? "denied by rule" };
			const allow = hit.find((r) => r.action === "allow");
			return allow ? { action: "allow" } : null;
		},
	});
	await driver.setModel("faux-appr/m1");

	let prompts = 0;
	const ends: Record<string, { output?: string; error?: string }> = {};
	const sink: AgentEventSink = {
		supportsApproval: true,
		onApprovalRequest: (requestId) => {
			prompts += 1;
			void driver.respondApproval(requestId, options.answer ?? "approve");
		},
		onTextDelta: () => {},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolEnd: (callId, res) => {
			ends[callId] = res;
		},
		onTurnComplete: () => {},
		onError: (error) => {
			ends.__error = { error: String(error) };
		},
	};
	await driver.sendPrompt("go", undefined, sink);
	await driver.dispose();
	return { prompts, ends };
}

describe("engine conformance · approval end to end", () => {
	it("deny rule blocks the tool and skips the popup entirely", async () => {
		const { prompts, ends } = await runTurn({
			rules: [rule("deny", ["fs:write"], { reason: "no writes in prod" })],
			toolCall: { name: "write", args: { path: "blocked.txt", content: "x" }, id: "w1" },
		});
		expect(prompts).toBe(0);
		expect(ends.w1?.error).toContain("denied");
		expect(ends.w1?.error).toContain("no writes in prod");
		// 真的没写盘：拒绝不是"回执说拒了，文件照样存在"。
		expect(() => readFileSync(join(workspace, "blocked.txt"), "utf8")).toThrow();
	});

	it("allow rule runs the tool without asking", async () => {
		const { prompts, ends } = await runTurn({
			rules: [rule("allow", ["fs:write"])],
			toolCall: { name: "write", args: { path: "allowed.txt", content: "ok" }, id: "w2" },
		});
		expect(prompts).toBe(0);
		expect(ends.w2?.error).toBeUndefined();
		expect(readFileSync(join(workspace, "allowed.txt"), "utf8")).toBe("ok");
	});

	it("asks the user when no rule matches", async () => {
		const { prompts } = await runTurn({
			rules: [],
			toolCall: { name: "write", args: { path: "asked.txt", content: "y" }, id: "w3" },
			answer: "approve",
		});
		expect(prompts).toBe(1);
		expect(readFileSync(join(workspace, "asked.txt"), "utf8")).toBe("y");
	});

	it("never asks for a read-only tool (capability-derived, not name-derived)", async () => {
		const { prompts } = await runTurn({
			rules: [],
			toolCall: { name: "ls", args: {}, id: "l1" },
			answer: "deny",
		});
		// 只读工具连弹窗都不该有：判据来自 `isReadOnlyTool()`（能力），不是工具名白名单。
		expect(prompts).toBe(0);
	});
});
