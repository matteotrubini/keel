import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Scope } from "../../server/core/runtime/scope.js";
import { NavigationOps } from "../../web/src/state/chat/navigation-ops/ops.js";
import type { Action } from "../../web/src/state/chat/types.js";

type Frame = Parameters<NavigationOps["noteFrame"]>[0];

function harness() {
	const actions: Action[] = [];
	const ops = new NavigationOps({ dispatch: (action) => void actions.push(action), now: () => 1000 });
	const clears = () => actions.filter((a) => a.type === "transition_clear").length;
	const starts = () => actions.filter((a) => a.type === "transition_start").length;
	return { actions, ops, clears, starts };
}

const snapshot = (patch: Record<string, unknown>): Frame =>
	({ type: "snapshot", state: { conversationId: "c-2", messages: [], ...patch } }) as unknown as Frame;
const conversations = (activeId: string): Frame =>
	({ type: "conversations", activeId, conversations: [] }) as unknown as Frame;
const progress = (patch: Record<string, unknown>): Frame =>
	({ type: "transition_progress", ...patch }) as unknown as Frame;

describe("Scope（注册即 effect，卸载自动回滚）", () => {
	it("teardown 逆序执行，dispose 幂等", () => {
		const order: string[] = [];
		const scope = new Scope(undefined, "root");
		scope.effect(() => () => order.push("first"));
		scope.effect(() => () => order.push("second"));
		scope.dispose("done");
		scope.dispose("again");
		expect(order).toEqual(["second", "first"]);
		expect(scope.disposed).toBe(true);
		expect(scope.disposeReason).toBe("done");
	});

	it("父 dispose 连带子 scope；定时器随 scope 自动清", () => {
		vi.useFakeTimers();
		try {
			const root = new Scope(undefined, "root");
			const child = root.derive("child");
			const fired = vi.fn();
			child.setTimeout(fired, 500);
			const interval = vi.fn();
			child.setInterval(interval, 100);
			vi.advanceTimersByTime(150);
			expect(interval).toHaveBeenCalledTimes(1);
			root.dispose("unmounted");
			expect(child.disposed).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(10_000);
			expect(fired).not.toHaveBeenCalled();
			expect(interval).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bail 是有序决策链：第一个非空结果胜出", () => {
		const scope = new Scope();
		const late = vi.fn(() => "late");
		scope.on("decide", () => null);
		scope.on("decide", () => "first");
		scope.on("decide", late);
		expect(scope.bail("decide", 1)).toBe("first");
		expect(late).not.toHaveBeenCalled();
	});

	it("dispose 之后登记 effect 会立刻回滚（迟到的登记不泄漏）", () => {
		const scope = new Scope();
		scope.dispose("done");
		const teardown = vi.fn();
		scope.effect(() => teardown);
		expect(teardown).toHaveBeenCalledTimes(1);
	});
});

describe("导航 op：一个 op 恰一个终态（#1153）", () => {
	it("new_chat：活动对话换了身份即落地，且只清一次", () => {
		const { ops, clears, starts } = harness();
		ops.start({ kind: "new_chat", baseline: { conversationId: "c-1" } });
		expect(starts()).toBe(1);
		// 还是原来那条 → 不结束
		ops.noteFrame(snapshot({ conversationId: "c-1" }));
		expect(clears()).toBe(0);
		// 换了 → 落地
		ops.noteFrame(snapshot({ conversationId: "c-2" }));
		expect(clears()).toBe(1);
		expect(ops.lastOutcome?.outcome).toBe("done");
		// 迟到的帧不许再动表现层
		ops.noteFrame(snapshot({ conversationId: "c-3" }));
		expect(clears()).toBe(1);
		expect(ops.active).toBeNull();
	});

	it("new_chat：同项目点「+」（没有工作区切换、拿不到 cwd 比对）也能收尾", () => {
		const { ops, clears } = harness();
		ops.start({ kind: "new_chat", target: "", baseline: { conversationId: "c-1", cwd: "/work/alpha" } });
		ops.noteFrame(conversations("c-9"));
		expect(clears()).toBe(1);
	});

	it("session：快照里的会话身份对得上即落地", () => {
		const { ops, clears } = harness();
		ops.start({ kind: "session", target: "/work/a.jsonl", baseline: {} });
		ops.noteFrame(snapshot({ sessionFile: "/work/a.jsonl", conversationId: "c-2" }));
		expect(clears()).toBe(1);
	});

	it("conversation：conversations 帧的 activeId 命中即落地", () => {
		const { ops, clears } = harness();
		ops.start({ kind: "conversation", target: "c-7", baseline: {} });
		ops.noteFrame(conversations("c-7"));
		expect(clears()).toBe(1);
	});

	it("cwd：只认服务端的 done 帧，别的 op 的帧不收它", () => {
		vi.useFakeTimers();
		try {
			const { ops, clears } = harness();
			ops.start({ kind: "cwd", target: "/work/beta", baseline: { cwd: "/work/alpha" } });
			ops.noteFrame(
				progress({ kind: "cwd", target: "/work/gamma", phase: "done", progress: 100, text: "", textEn: "" }),
			);
			expect(clears()).toBe(0);
			expect(ops.active?.kind).toBe("cwd");
			ops.noteFrame(
				progress({ kind: "cwd", target: "/work/beta", phase: "done", progress: 100, text: "", textEn: "" }),
			);
			// done 帧先落到表现层（100%），180ms 后进度条才消失（与历史节奏一致）。
			expect(ops.lastOutcome?.outcome).toBe("done");
			vi.advanceTimersByTime(180);
			expect(clears()).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("失败 notice 立刻收尾（不再靠 20 秒兜底）", () => {
		const { ops, clears } = harness();
		ops.start({ kind: "cwd", target: "/work/beta", baseline: {} });
		ops.noteFrame({ type: "notice", level: "error", text: "切不过去" } as unknown as Frame);
		expect(clears()).toBe(1);
		expect(ops.lastOutcome?.outcome).toBe("failed");
	});

	it("断连 → aborted（以前会留僵尸进度条到超时）", () => {
		const { ops, clears } = harness();
		ops.start({ kind: "new_chat", baseline: { conversationId: "c-1" } });
		ops.noteConnection(false);
		expect(clears()).toBe(1);
		expect(ops.lastOutcome?.outcome).toBe("aborted");
	});

	it("新 op 顶掉旧 op：旧的按 superseded 收尾，表现层仍是一条", () => {
		const { ops, clears, starts } = harness();
		ops.start({ kind: "cwd", target: "/work/beta", baseline: {} });
		ops.start({ kind: "conversation", target: "c-7", baseline: {} });
		expect(clears()).toBe(1);
		expect(starts()).toBe(2);
		expect(ops.active?.kind).toBe("conversation");
	});

	it("必然终态：20 秒没等到任何帧也会收尾成 timeout", () => {
		vi.useFakeTimers();
		try {
			const { ops, clears } = harness();
			ops.start({ kind: "new_chat", baseline: { conversationId: "c-1" } });
			vi.advanceTimersByTime(20_000);
			expect(clears()).toBe(1);
			expect(ops.lastOutcome?.outcome).toBe("timeout");
			// 收尾后定时器与动画都不该留下
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("服务端 done 帧：先落 100% 再按历史节奏消失", () => {
		vi.useFakeTimers();
		try {
			const { ops, actions, clears } = harness();
			ops.start({ kind: "cwd", target: "/work/beta", baseline: {} });
			ops.noteFrame(
				progress({ kind: "cwd", target: "/work/beta", phase: "done", progress: 100, text: "", textEn: "" }),
			);
			const doneFrame = actions.find((a) => a.type === "transition_progress");
			expect(doneFrame).toBeTruthy();
			expect(clears()).toBe(0);
			vi.advanceTimersByTime(180);
			expect(clears()).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("服务卸载后不再接新 op", () => {
		const { ops, starts } = harness();
		ops.dispose("unmounted");
		ops.start({ kind: "new_chat", baseline: {} });
		expect(starts()).toBe(0);
	});
});

describe("单源守卫：进度条的决策只在 navigation-ops", () => {
	const root = new URL("../../web/src/", import.meta.url).pathname;

	function walk(dir: string, out: string[] = []): string[] {
		for (const entry of readdirSync(dir)) {
			const full = join(dir, entry);
			if (statSync(full).isDirectory()) walk(full, out);
			else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
		}
		return out;
	}

	it("transition_* 的 dispatch 只允许出现在 navigation-ops/（reducer 只收不判）", () => {
		const allowed = ["state/chat/navigation-ops/"];
		const offenders = walk(root)
			.filter((file) => {
				const rel = file.slice(root.length);
				if (allowed.some((prefix) => rel.startsWith(prefix))) return false;
				if (rel.startsWith("state/chat/reducer/") || rel === "state/chat/types.ts") return false;
				const source = readFileSync(file, "utf8");
				return /type:\s*"transition_(start|progress|tick|clear)"/.test(source);
			})
			.map((file) => file.slice(root.length));
		expect(offenders).toEqual([]);
	});
});
