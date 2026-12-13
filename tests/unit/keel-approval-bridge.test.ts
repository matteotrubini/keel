/**
 * 审批桥单测：挂起 / 回执 / 中止 / 销毁四条路径都必须有人收尾。
 *
 * 这些场景以前只能靠端到端会话（点弹窗）验证，泄漏一个挂起的 promise 也看不出来——
 * 现在直接对着 `ApprovalBridge` 断言待决集合与结论。
 */
import { describe, expect, it } from "vitest";
import { ApprovalBridge } from "../../server/keel-engine/keel-approval-bridge.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

interface Request {
	requestId: string;
	toolName: string;
	args: Record<string, unknown>;
}

function fakeSink(requests: Request[]): AgentEventSink {
	return {
		supportsApproval: true,
		onApprovalRequest: (requestId: string, toolName: string, args: Record<string, unknown>) =>
			requests.push({ requestId, toolName, args }),
	} as unknown as AgentEventSink;
}

const call = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => ({
	tool: { name },
	args,
	...(signal ? { signal } : {}),
});

describe("keel approval bridge", () => {
	it("auto-allows when approvals are off or the sink cannot ask", async () => {
		const off = new ApprovalBridge({ sink: () => fakeSink([]), enabled: () => false });
		// 短路口是同步返回的（不等宿主），只有真正发问才返回 promise。
		expect(off.decide(call("write"))).toBe("allow");

		const noSink = new ApprovalBridge({ sink: () => null, enabled: () => true });
		expect(noSink.decide(call("write"))).toBe("allow");

		const unsupported = new ApprovalBridge({
			sink: () => ({ supportsApproval: false }) as unknown as AgentEventSink,
			enabled: () => true,
		});
		expect(unsupported.decide(call("write"))).toBe("allow");
	});

	it("suspends until the host replies, and snapshots args at request time", async () => {
		const requests: Request[] = [];
		const bridge = new ApprovalBridge({
			sink: () => fakeSink(requests),
			enabled: () => true,
			newRequestId: () => "req-1",
		});
		const args = { path: "src/app.ts" };
		const decision = bridge.decide(call("write", args));
		expect(requests).toEqual([{ requestId: "req-1", toolName: "write", args: { path: "src/app.ts" } }]);
		expect(bridge.pendingCount).toBe(1);

		// 请求发出后工具参数被改写，弹窗里的参数不受影响。
		args.path = "changed.ts";
		expect(requests[0]!.args).toEqual({ path: "src/app.ts" });

		expect(bridge.respond("req-1", "edit", { path: "src/edited.ts" })).toBe(true);
		await expect(decision).resolves.toEqual({ allow: true, editedArgs: { path: "src/edited.ts" } });
		expect(bridge.pendingCount).toBe(0);
		// 重复回执按「已不在待决集合」处理，不会二次决议。
		expect(bridge.respond("req-1", "approve")).toBe(false);
	});

	it("denies with the host reason when the user rejects", async () => {
		const bridge = new ApprovalBridge({ sink: () => fakeSink([]), enabled: () => true, newRequestId: () => "r" });
		const decision = bridge.decide(call("bash"));
		expect(bridge.respond("r", "deny", undefined, "用户拒绝")).toBe(true);
		await expect(decision).resolves.toEqual({ allow: false, reason: "用户拒绝" });
	});

	it("settles pending requests on abort, and forgets them afterwards", async () => {
		const bridge = new ApprovalBridge({ sink: () => fakeSink([]), enabled: () => true, newRequestId: () => "r" });
		const ac = new AbortController();
		const decision = bridge.decide(call("write", {}, ac.signal));
		expect(bridge.pendingCount).toBe(1);

		ac.abort();
		await expect(decision).resolves.toEqual({ allow: false, reason: "Aborted" });
		expect(bridge.pendingCount).toBe(0);
		expect(bridge.respond("r", "approve")).toBe(false);
	});

	it("denies everything still pending when the driver is disposed", async () => {
		let seq = 0;
		const bridge = new ApprovalBridge({
			sink: () => fakeSink([]),
			enabled: () => true,
			newRequestId: () => `r${++seq}`,
		});
		const first = bridge.decide(call("write"));
		const second = bridge.decide(call("bash"));
		bridge.cancelAll("Driver disposed");

		await expect(first).resolves.toEqual({ allow: false, reason: "Driver disposed" });
		await expect(second).resolves.toEqual({ allow: false, reason: "Driver disposed" });
		expect(bridge.pendingCount).toBe(0);
	});
});
