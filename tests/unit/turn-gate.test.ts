import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ClockPort } from "../../server/core/runtime/contracts/ports.js";
import type { TurnCapableSession } from "../../server/core/runtime/contracts/session.js";
import { TurnGatedError, TurnRunner, turnGateOf } from "../../server/core/runtime/domains/turns/index.js";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import { codeFiles } from "../helpers/guard-roots.js";

/**
 * 入站门（`domains/turns/gate.ts`）与投递回执的守卫。
 *
 * 盯住三条不变式：压缩期**一个入站口都不许碰 SDK**；门关时只有「留队」或「如实 missed」两种结论；
 * 回执只在 SDK 真的收下这段输入之后才说 `started`（受理之后的失败仍算已投递）。
 */
const clock: ClockPort = { now: () => 1_000, after: () => () => {} };

type Preflight = (disposition: "started" | "queued" | "handled") => void;
type PromptFn = (text: string, options?: { preflightResult?: Preflight }) => Promise<void>;

function makeConversation(): Conversation {
	return new Conversation({ id: "c1", clientId: "cl", cwd: "/w", kind: "user", createdAt: 1_000 });
}

function sessionWith(prompt: PromptFn): TurnCapableSession {
	return { prompt, dispose: () => {}, isStreaming: false } as unknown as TurnCapableSession;
}

describe("turnGateOf：门态只有三种", () => {
	it("idle/running 且没在压缩 = open；压缩门关 = compacting；退役 = closed", () => {
		const conv = makeConversation();
		expect(turnGateOf(conv)).toBe("open");
		conv.beginTurn(1);
		expect(turnGateOf(conv)).toBe("open");
		conv.setCompaction({ reason: "manual", startedAt: 2, phase: "running" });
		expect(turnGateOf(conv)).toBe("compacting");
		conv.setCompaction(null);
		conv.retire();
		expect(turnGateOf(conv)).toBe("closed");
	});
});

describe("压缩门：喂轮入口一律不碰 SDK", () => {
	it("start / steer / startCustom 在门关时抛 TurnGatedError", async () => {
		const conv = makeConversation();
		conv.setCompaction({ reason: "manual", startedAt: 2, phase: "running" });
		const prompt = vi.fn<PromptFn>(async () => {});
		const runner = new TurnRunner({ clock });

		await expect(runner.start(conv, sessionWith(prompt), "hi")).rejects.toBeInstanceOf(TurnGatedError);
		await expect(runner.steer(conv, sessionWith(prompt), "hi")).rejects.toBeInstanceOf(TurnGatedError);
		await expect(runner.startCustom(conv, async () => {})).rejects.toBeInstanceOf(TurnGatedError);
		expect(prompt).not.toHaveBeenCalled();
		expect(conv.compaction).not.toBeNull();
	});
});

describe("deliver 回执：门关只留队、受理后才算 started", () => {
	it("门关 + park：queued，SDK 不被打扰，原文交给留队口", async () => {
		const conv = makeConversation();
		conv.setCompaction({ reason: "manual", startedAt: 2, phase: "running" });
		const prompt = vi.fn<PromptFn>(async () => {});
		const park = vi.fn(() => true);
		const runner = new TurnRunner({ clock });

		const receipt = await runner.deliver(conv, sessionWith(prompt), "定时唤醒正文", { park });
		expect(receipt).toEqual({ state: "queued" });
		expect(park).toHaveBeenCalledWith("c1", "定时唤醒正文");
		expect(prompt).not.toHaveBeenCalled();
	});

	it("门关且没有留队能力：如实 missed 并带上原因（不假装收下）", async () => {
		const conv = makeConversation();
		conv.setCompaction({ reason: "manual", startedAt: 2, phase: "running" });
		const runner = new TurnRunner({ clock });

		const receipt = await runner.deliver(conv, sessionWith(vi.fn<PromptFn>()), "hi");
		expect(receipt.state).toBe("missed");
		expect(receipt.error).toContain("compacting");
	});

	it("运行中撞上压缩：先判门再 steer（消息不会先塞进要被 abort 的那一轮）", async () => {
		const conv = makeConversation();
		conv.beginTurn(1);
		conv.setCompaction({ reason: "manual", startedAt: 2, phase: "running" });
		const prompt = vi.fn<PromptFn>(async () => {});
		const park = vi.fn(() => true);
		const runner = new TurnRunner({ clock });

		const receipt = await runner.deliver(conv, sessionWith(prompt), "插话", { park });
		expect(receipt).toEqual({ state: "queued" });
		expect(prompt).not.toHaveBeenCalled();
		expect(park).toHaveBeenCalledTimes(1);
	});

	it("空闲态：SDK 受理后这一轮才失败（401）= started，不退回 missed 让上层重跑", async () => {
		const conv = makeConversation();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const outcomes: string[] = [];
		const runner = new TurnRunner({ clock, events: { onTurnSettled: (_id, outcome) => outcomes.push(outcome) } });
		const prompt = vi.fn<PromptFn>(async (_text, options) => {
			options?.preflightResult?.("started");
			throw new Error("401 unauthorized");
		});

		const receipt = await runner.deliver(conv, sessionWith(prompt), "hi");
		expect(receipt).toEqual({ state: "started" });
		await vi.waitFor(() => expect(outcomes).toEqual(["failed"]));
		expect(conv.phase).toBe("idle");
		errorSpy.mockRestore();
	});

	it("空闲态：受理前就失败（没有模型）= missed，原因带回调用方", async () => {
		const conv = makeConversation();
		const runner = new TurnRunner({ clock });
		const prompt = vi.fn<PromptFn>(async () => {
			throw new Error("No model selected");
		});

		const receipt = await runner.deliver(conv, sessionWith(prompt), "hi");
		expect(receipt.state).toBe("missed");
		expect(receipt.error).toBe("No model selected");
		expect(conv.phase).toBe("idle");
	});

	it("SDK 把输入排进别人的轮（queued）：相位还回去，不结算成我们的一轮", async () => {
		const conv = makeConversation();
		const outcomes: string[] = [];
		const runner = new TurnRunner({ clock, events: { onTurnSettled: (_id, outcome) => outcomes.push(outcome) } });
		const prompt = vi.fn<PromptFn>(async (_text, options) => {
			options?.preflightResult?.("queued");
		});

		const receipt = await runner.deliver(conv, sessionWith(prompt), "hi");
		expect(receipt).toEqual({ state: "started" });
		await vi.waitFor(() => expect(runner.isStreaming("c1")).toBe(false));
		expect(conv.phase).toBe("idle");
		expect(outcomes).toEqual([]);
		expect(await runner.whenIdle("c1")).toBeUndefined();
	});
});

describe("压缩拒收的文案匹配只有一份", () => {
	const GATE = join("domains", "turns", "gate.ts");

	it("除 gate.ts 外没有第二份 `/compaction is in progress/i`", () => {
		const pattern = /\/compaction is in progress\/i/;
		const offenders = codeFiles()
			.filter((file) => !file.endsWith(GATE))
			.filter((file) => pattern.test(readFileSync(file, "utf8")));
		expect(offenders).toEqual([]);
	});
});
