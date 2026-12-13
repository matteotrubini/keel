/**
 * 投递语义的跨引擎对齐守卫：两个门**同构但不共享**，这里把"同构"钉成可执行断言。
 *
 * 只锁重叠的格子（open ≈ idle、compacting ≈ compacting、closed ≈ retired），外加一条"引擎自己的
 * 笛卡尔积必须全覆盖"的兜底。任何一侧改了语义（比如 closed 从 reject 变 queue，或引擎的
 * compacting 期放行 prompt）都会红——这正是"两个引擎同一套投递语义"能落地的方式：不是合并代码，
 * 而是让分裂立刻可见。
 */
import { describe, expect, it } from "vitest";
import {
	DELIVERY_GUARANTEES,
	DELIVERY_OUTCOMES,
	enginePhaseForHostGate,
	outcomeForHostGate,
	type HostGateState,
} from "../../server/core/contracts/delivery-semantics.js";
import { turnGateOf } from "../../server/core/runtime/domains/turns/gate.js";
import { planLiveDelivery, type LiveDeliveryPlan } from "../../server/universal/live-delivery.js";
import {
	DELIVERY_KINDS,
	DELIVERY_PHASES,
	deliveryMode,
	type DeliveryVerdict,
} from "../../keel-engine/src/runtime/delivery-gate.js";

const HOST_STATES: readonly HostGateState[] = ["open", "compacting", "closed"];

/** 用最小信号构造 Conversation 投影（只看两个字段，见 `turnGateOf`）。 */
const gateOf = (acceptsTurns: boolean, compacting: boolean): HostGateState =>
	turnGateOf({ acceptsTurns, compaction: compacting ? { requested: true, startedAt: 0 } : undefined } as never);

describe("delivery semantics across engines", () => {
	it("speaks one vocabulary: four outcomes, each with a guarantee", () => {
		expect([...DELIVERY_OUTCOMES].sort()).toEqual(["queue", "reject", "run", "steer"]);
		for (const outcome of DELIVERY_OUTCOMES) {
			expect(DELIVERY_GUARANTEES[outcome].length).toBeGreaterThan(10);
		}
	});

	it("maps the host gate states onto engine phases and outcomes consistently", () => {
		expect(gateOf(true, false)).toBe("open");
		expect(gateOf(true, true)).toBe("compacting");
		expect(gateOf(false, false)).toBe("closed");

		for (const state of HOST_STATES) {
			const expected = outcomeForHostGate(state);
			// 宿主契约：open→run / compacting→queue / closed→reject。
			expect(expected).toBe(state === "open" ? "run" : state === "compacting" ? "queue" : "reject");
			// 引擎在同构相位上必须给同一个结论（这是"两个引擎同一套语义"的可执行定义）。
			const engineOutcome: DeliveryVerdict = deliveryMode(enginePhaseForHostGate(state), "prompt");
			expect(engineOutcome, `${state} → ${enginePhaseForHostGate(state)}`).toBe(expected);
		}
	});

	it("keeps the engine gate total: every (phase, kind) pair has a verdict", () => {
		const legal = new Set<DeliveryVerdict>(["run", "steer", "queue", "reject"]);
		const table: string[] = [];
		for (const phase of DELIVERY_PHASES) {
			for (const kind of DELIVERY_KINDS) {
				const verdict = deliveryMode(phase, kind);
				expect(legal.has(verdict), `${phase}/${kind} → ${verdict}`).toBe(true);
				table.push(`${phase}/${kind}=${verdict}`);
			}
		}
		// 抽几格守住最容易改错的三条：退役 fail-closed、压缩期一律排队、idle 的 steer 等同开新轮。
		expect(table).toContain("retired/prompt=reject");
		expect(table).toContain("retiring/steer=reject");
		expect(table).toContain("compacting/steer=queue");
		expect(table).toContain("running/steer=steer");
		expect(table).toContain("running/prompt=queue");
		expect(table).toContain("idle/steer=run");
	});

	it("keeps the live-delivery plan honest: three ways in, two order invariants", () => {
		const plans = new Set<LiveDeliveryPlan>();
		// 不变式 1：抢占式注入不能与在飞工具共存（否则正在跑的工具拿不到结果）。
		for (const pendingToolCalls of [0, 1, 3]) {
			for (const injectPreempts of [true, false]) {
				for (const steerQueueDepth of [0, 1]) {
					const plan = planLiveDelivery({
						isSlash: false,
						canInject: true,
						injectPreempts,
						pendingToolCalls,
						steerQueueDepth,
						followUpQueueDepth: 0,
					});
					plans.add(plan);
					if (pendingToolCalls > 0 && injectPreempts) expect(plan).not.toBe("inject");
					// 不变式 2：队列非空时不越过已排队的消息。
					if (steerQueueDepth > 0) expect(plan).not.toBe("inject");
				}
			}
		}
		// 三种去处都在用：没有死分支。
		plans.add(
			planLiveDelivery({
				isSlash: false,
				canInject: false,
				injectPreempts: false,
				pendingToolCalls: 0,
				steerQueueDepth: 0,
				followUpQueueDepth: 0,
			}),
		);
		expect([...plans].sort()).toEqual(["abort-resend", "enqueue-steer", "inject"]);
	});

	it("never silently drops a delivery: queue and reject are explicit, not 'nothing happens'", () => {
		// 三个非 steer 结论互不重叠：调用方据此决定"留队重投"还是"如实拒绝"。
		expect(new Set(DELIVERY_OUTCOMES).size).toBe(4);
		expect(outcomeForHostGate("closed")).toBe("reject");
		expect(outcomeForHostGate("compacting")).toBe("queue");
	});
});
