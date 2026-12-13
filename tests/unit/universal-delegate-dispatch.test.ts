/**
 * 派活路由的守卫：谁的话进哪个对话。
 *
 * 这里的错误都是「静默」的——请求丢掉（用户以为发出去了）、被派两次（执行对话重复施工）、
 * 或者把计划模式的请求也派走（本该主对话出计划）。所以每个分支都单独钉一条。
 */
import { describe, expect, it } from "vitest";
import { delegateCompletionNotice, dispatchToDelegate } from "../../server/universal/delegate-dispatch.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function conv(overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id: "uconv-reviewer",
		cwd: "/repo",
		title: "审查者",
		createdAt: 0,
		updatedAt: 0,
		messages: [],
		...overrides,
	} as UniversalConversation;
}

function host(overrides: Partial<Parameters<typeof dispatchToDelegate>[0]> = {}) {
	const sent: Array<{ convId: string; text: string }> = [];
	const notices: Array<{ level: string; text: string }> = [];
	const created: string[] = [];
	const bindings: Array<[string, string | null]> = [];
	const registry = new Map<string, UniversalConversation>();
	const base = {
		getConversation: (id: string) => registry.get(id),
		createExecutor: (parent: UniversalConversation, title: string) => {
			const exec = conv({ id: `uconv-exec-${created.length + 1}`, title, cwd: parent.cwd });
			created.push(exec.id);
			registry.set(exec.id, exec);
			return exec;
		},
		setDelegateConvId: (parentId: string, execId: string | null) => bindings.push([parentId, execId]),
		sendTo: (target: UniversalConversation, text: string) => sent.push({ convId: target.id, text }),
		notice: (level: "info" | "error", text: string) => notices.push({ level, text }),
		lang: () => "zh",
		flush: () => undefined,
		...overrides,
	};
	return { impl: base, sent, notices, created, bindings, registry };
}

describe("delegate dispatch", () => {
	it("does nothing when the mode is off, plan mode wins, or the text is blank", () => {
		const h = host();
		expect(dispatchToDelegate(h.impl, conv(), "帮忙改一下")).toBe(false);
		expect(dispatchToDelegate(h.impl, conv({ delegateMode: true, planMode: true }), "帮忙改一下")).toBe(false);
		expect(dispatchToDelegate(h.impl, conv({ delegateMode: true }), "   ")).toBe(false);
		expect(h.sent).toEqual([]);
	});

	it("creates the executor once, binds it, then reuses it for later dispatches", () => {
		const h = host();
		const reviewer = conv({ delegateMode: true });

		expect(dispatchToDelegate(h.impl, reviewer, "第一件事")).toBe(true);
		expect(h.created).toEqual(["uconv-exec-1"]);
		expect(h.bindings).toEqual([["uconv-reviewer", "uconv-exec-1"]]);
		expect(h.sent).toEqual([{ convId: "uconv-exec-1", text: "第一件事" }]);
		expect(h.notices.at(-1)).toMatchObject({ level: "info" });
		expect(h.notices.at(-1)!.text).toContain("已派给执行对话");

		// 绑定记到 reviewer 上之后，第二句直接派给同一个执行对话，不再新建。
		reviewer.delegateConvId = "uconv-exec-1";
		expect(dispatchToDelegate(h.impl, reviewer, "第二件事")).toBe(true);
		expect(h.created).toHaveLength(1);
		expect(h.sent.map((entry) => entry.text)).toEqual(["第一件事", "第二件事"]);
	});

	it("re-creates the executor when the bound conversation is gone", () => {
		const h = host();
		const reviewer = conv({ delegateMode: true, delegateConvId: "uconv-deleted" });
		expect(dispatchToDelegate(h.impl, reviewer, "继续")).toBe(true);
		expect(h.created).toEqual(["uconv-exec-1"]);
		expect(h.bindings).toEqual([["uconv-reviewer", "uconv-exec-1"]]);
	});

	it("reports the failure and does not claim the turn when dispatch throws", () => {
		const h = host({
			sendTo: () => {
				throw new Error("engine offline");
			},
		});
		const reviewer = conv({ delegateMode: true });
		expect(dispatchToDelegate(h.impl, reviewer, "派一下")).toBe(false);
		expect(h.notices.at(-1)).toMatchObject({ level: "error" });
		expect(h.notices.at(-1)!.text).toContain("engine offline");
	});

	it("summarizes the executor's last assistant text for the completion receipt", () => {
		const executor = conv({
			messages: [
				{ id: "m1", role: "user", content: [{ type: "text", text: "改一下" }] },
				{ id: "m2", role: "assistant", content: [{ type: "text", text: "  已把 a.ts 改好，测试通过。 " }] },
			],
		} as Partial<UniversalConversation>);
		expect(delegateCompletionNotice(executor)).toEqual({
			text: "🔎 执行对话已完成：已把 a.ts 改好，测试通过。",
			textEn: "🔎 Executor finished: 已把 a.ts 改好，测试通过。",
		});
		expect(delegateCompletionNotice(conv())).toBeNull();
	});
});
