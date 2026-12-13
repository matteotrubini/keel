/**
 * Responsibility: 会话过户（`take_over_conversation`）的**事务性**守卫 —— 成功搬走、失败原样退回。
 * Invariants: 回滚只动「真插进目标过」的对话（`inserted`），不许拿目标的空壳覆盖来源活着的会话；
 *   跨 await 期间只认进函数时抓的原始 id；失败必须给双方各一条如实回执。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import type { ClientRuntime } from "../../server/core/runtime/app/client-runtime.js";
import { executeTakeOverConversation, type TakeoverDeps } from "../../server/core/runtime/app/engine-takeover.js";

const WORK = "/fake/work";

function conv(id: string, clientId: string): Conversation {
	return new Conversation({ id, clientId, cwd: WORK, kind: "user", createdAt: 1, title: id });
}

/** 只实现过户会碰的那几个方法：注册表读/写、active、publisher、两个 push、surface 的 markListed。 */
function fakeRuntime(clientId: string, convs: Conversation[], activeId?: string) {
	const byId = new Map(convs.map((c) => [c.id, c]));
	let active = activeId ?? convs[0]?.id ?? "";
	let seq = 0;
	const marked: string[] = [];
	const registry = {
		get: (id: string) => byId.get(id),
		list: () => [...byId.values()],
		has: (id: string) => byId.has(id),
		activeId: () => active,
		activate: (id: string) => {
			active = id;
		},
		add: (c: Conversation) => {
			byId.set(c.id, c);
		},
		remove: (id: string) => {
			byId.delete(id);
		},
		nextSeq: () => ++seq,
		createConversation: () => {
			throw new Error("本次用例不该走到建空对话分支");
		},
	};
	const runtime = {
		registry,
		publisher: { switchConversation: () => {}, flush: () => {} },
		pushConversations: () => {},
		pushQuestionQueue: () => {},
		surface: () => ({ conversations: () => ({ markListed: (id: string) => marked.push(id) }) }),
		options: { clientId, transport: {} },
	};
	return {
		runtime: runtime as unknown as ClientRuntime,
		registry,
		marked,
		active: () => active,
		has: (id: string) => byId.has(id),
		get: (id: string) => byId.get(id),
	};
}

function depsOf(sourceId: string, targetId: string) {
	const source = fakeRuntime(sourceId, [conv("c-1", sourceId), conv("c-2", sourceId)], "c-2");
	const target = fakeRuntime(targetId, [conv("t-9", targetId)]);
	const notices: { to: string; level: string; text: string }[] = [];
	const deps: TakeoverDeps = {
		runtimes: new Map([
			[sourceId, source.runtime],
			[targetId, target.runtime],
		]),
		takeoverFlights: new Map(),
		notifyExternalRunning: () => {},
		sendNotice: (to, notice) => {
			const n = notice as { level?: string; text?: string };
			notices.push({ to, level: n.level ?? "", text: n.text ?? "" });
		},
	};
	return { deps, source, target, notices };
}

afterEach(() => {
	delete process.env.KEEL_TEST_TAKEOVER_FAIL_INSERT;
	vi.restoreAllMocks();
});

describe("会话过户的事务性", () => {
	it("成功路径：对话连同 active 一起搬到目标，来源不再持有", async () => {
		const { deps, source, target, notices } = depsOf("A", "B");

		await executeTakeOverConversation(deps, "B", "A", "c-1");

		expect(source.has("c-1")).toBe(false);
		expect(target.has("c-1")).toBe(true);
		expect(target.get("c-1")?.meta.clientId).toBe("B");
		expect(target.active()).toBe("c-1");
		expect(target.marked).toContain("c-1");
		expect(notices.map((n) => n.to).sort()).toEqual(["A", "B"]);
		expect(notices.every((n) => n.level === "info")).toBe(true);
		expect(deps.takeoverFlights.size).toBe(0);
	});

	it("插入阶段失败：对话原样退回来源、目标不留半成品、双方都收到如实回执", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		process.env.KEEL_TEST_TAKEOVER_FAIL_INSERT = "1";
		const { deps, source, target, notices } = depsOf("A", "B");

		await executeTakeOverConversation(deps, "B", "A", "c-1");

		// 来源的持有权、归属、激活对话一样不差
		expect(source.has("c-1")).toBe(true);
		expect(source.get("c-1")?.meta.clientId).toBe("A");
		expect(source.get("c-1")?.meta.id).toBe("c-1");
		expect(source.active()).toBe("c-1");
		// 目标不留半成品
		expect(target.has("c-1")).toBe(false);
		expect(target.active()).toBe("t-9");
		// 双方各一条：来源说「退回来了」，目标说「失败了」
		expect(notices.some((n) => n.to === "A" && n.text.includes("退回"))).toBe(true);
		expect(notices.some((n) => n.to === "B" && n.level === "warning" && n.text.includes("过户失败"))).toBe(true);
		// 失败也要摘掉 in-flight（否则这条对话再也过不了户）
		expect(deps.takeoverFlights.size).toBe(0);
	});

	it("来源已不存在该对话：只回执不搬家", async () => {
		const { deps, source, target, notices } = depsOf("A", "B");

		await executeTakeOverConversation(deps, "B", "A", "c-404");

		expect(source.has("c-1")).toBe(true);
		expect(target.has("c-1")).toBe(false);
		expect(notices).toHaveLength(1);
		expect(notices[0]!.level).toBe("warning");
		expect(deps.takeoverFlights.size).toBe(0);
	});
});
