import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConversationOrder,
	conversationOrder,
	conversationOrderScope,
	recordUserPrompt,
} from "../../web/src/conversation-order";

const scope = conversationOrderScope("pi", "/project");
const ids = <T extends { id: string }>(items: T[]) => items.map((item) => item.id);
const identity = <T>(item: T) => item;

afterEach(() => {
	conversationOrder.clear();
	vi.restoreAllMocks();
});

describe("page conversation order", () => {
	it("updates timestamps when a conversation or session has a newer modified time", () => {
		const order = new ConversationOrder();
		const initial = [
			{ id: "newer", modified: 200 },
			{ id: "older", modified: 100 },
			{ id: "tie", modified: 100 },
		];
		expect(ids(order.sort(scope, initial, identity))).toEqual(["newer", "older", "tie"]);
		const updated = [{ ...initial[2], modified: 900 }, { ...initial[1], modified: 500 }, initial[0]];
		expect(ids(order.sort(scope, updated, identity))).toEqual(["tie", "older", "newer"]);
	});

	it("only explicit user prompts move a known conversation above every other conversation", () => {
		const order = new ConversationOrder();
		const items = [
			{ id: "latest", modified: 300 },
			{ id: "middle", modified: 200 },
			{ id: "oldest", modified: 100 },
		];
		order.sort(scope, items, identity);
		order.promote(scope, items[2]);
		expect(ids(order.sort(scope, items, identity))).toEqual(["oldest", "latest", "middle"]);
		order.promote(scope, items[1]);
		expect(ids(order.sort(scope, items, identity))).toEqual(["middle", "oldest", "latest"]);
	});

	it("keeps the same identity when history becomes active, a session is reopened, or ownership changes", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const history = { path: "E:/project/older.jsonl", sessionId: "older-session", modified: 100 };
		order.sort(scope, [recent, history], identity);
		const active = {
			id: "new-owner-id",
			sessionFile: "e:\\PROJECT\\older.jsonl",
			sessionId: "older-session",
			modified: 100,
		};
		expect(ids(order.sort(scope, [active, recent], identity))).toEqual(["recent", "new-owner-id"]);
		order.promote(scope, active);
		expect(order.sort(scope, [recent, history], identity)).toEqual([history, recent]);
	});

	it("does not merge different sessions when a server restart reuses a runtime conversation ID", () => {
		const order = new ConversationOrder();
		const previous = { id: "c1", sessionId: "previous-session", sessionFile: "/project/previous.jsonl", modified: 100 };
		const recent = { id: "c2", sessionId: "recent-session", modified: 200 };
		order.sort(scope, [recent, previous], identity);
		const previousKey = order.key(scope, previous);
		const replacement = {
			id: "c1",
			sessionId: "replacement-session",
			sessionFile: "/project/replacement.jsonl",
			modified: 150,
		};
		const history = { sessionId: previous.sessionId, path: previous.sessionFile, modified: 100 };
		const current = [replacement, recent, history];
		const sessions = () => order.sort(scope, current, identity).map((entry) => entry.sessionId);
		expect(sessions()).toEqual(["recent-session", "replacement-session", "previous-session"]);
		expect(order.key(scope, replacement)).not.toBe(previousKey);
		order.promote(scope, replacement);
		expect(sessions()).toEqual(["replacement-session", "recent-session", "previous-session"]);
	});

	it("does not lose a first-message promotion when a new conversation gains its session identity", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const pending = { id: "pending", modified: 50 };
		order.sort(scope, [recent, pending], identity);
		order.promote(scope, pending);
		const history = { path: "/project/new.jsonl", sessionId: "new-session", modified: 10 };
		order.sort(scope, [history], identity);
		const saved = { ...pending, sessionFile: history.path, sessionId: history.sessionId };
		order.sort(scope, [saved], identity);
		expect(order.sort(scope, [recent, history], identity)).toEqual([history, recent]);
	});

	it("keeps a promoted new conversation at the top when its placeholder sessionId (= conv.id) upgrades to a real sessionId", () => {
		const order = new ConversationOrder();
		const recent = { id: "c-1", sessionId: "sess-1", modified: 200 };
		order.sort(scope, [recent], identity);
		const initial = { id: "c-2", sessionId: "c-2" };
		order.observe(scope, [initial], false);
		order.promote(scope, initial, "new-chat:c-2");
		const upgraded = { id: "c-2", sessionId: "real-uuid-2", sessionFile: "/project/new-2.jsonl" };
		expect(ids(order.sort(scope, [recent, upgraded], identity))).toEqual(["c-2", "c-1"]);
	});

	it("a new subagent never promotes its parent; directly messaging a nested subagent promotes the complete tree", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const parent = { id: "parent", modified: 100 };
		order.sort(scope, [recent, parent], identity);
		const child = { id: "child", parentId: "parent", modified: 400 };
		const grandchild = { id: "grandchild", parentId: "child", modified: 500 };
		order.sort(scope, [grandchild, child, parent, recent], identity);
		expect(ids(order.sort(scope, [parent, recent], identity))).toEqual(["recent", "parent"]);
		order.promote(scope, grandchild);
		expect(ids(order.sort(scope, [parent, recent], identity))).toEqual(["parent", "recent"]);
	});

	it("isolates engines and projects while accepting equivalent Windows paths", () => {
		const order = new ConversationOrder();
		const items = [
			{ id: "recent", modified: 200 },
			{ id: "old", modified: 100 },
		];
		const windowsScope = conversationOrderScope("pi", "E:\\Project\\");
		order.sort(windowsScope, items, identity);
		order.promote(windowsScope, items[1]);
		expect(ids(order.sort(conversationOrderScope("pi", "e:/project"), items, identity))).toEqual(["old", "recent"]);
		for (const other of [conversationOrderScope("dsh", "e:/project"), conversationOrderScope("pi", "/elsewhere")]) {
			expect(ids(order.sort(other, items, identity))).toEqual(["recent", "old"]);
		}
	});

	it("records a direct child prompt in the root project even when the child runs in a worktree", () => {
		const recent = { id: "recent", cwd: "/project", modified: 200 };
		const parent = { id: "parent", cwd: "/project", modified: 100 };
		const child = { id: "child", parentId: "parent", cwd: "/worktree", modified: 300 };
		// 左栏只读项目作用域（`("all", 项目 cwd)`）：提升只落在这里，不另写一份 engine 作用域的账。
		const projectScope = conversationOrderScope("all", "/project");
		conversationOrder.sort(projectScope, [recent, parent, child], identity);
		recordUserPrompt({ engine: "pi", cwd: "/worktree", conversationId: "child" }, [child, parent, recent]);
		expect(ids(conversationOrder.sort(projectScope, [recent, parent], identity))).toEqual(["parent", "recent"]);
	});

	it("多个对话同时跑时，引擎输出推高的最近活动时间不会重排（只认用户创作时间）", () => {
		const order = new ConversationOrder();
		const older = { id: "older", modified: 100, editedAt: 100 };
		const newer = { id: "newer", modified: 200, editedAt: 200 };
		expect(ids(order.sort(scope, [older, newer], identity))).toEqual(["newer", "older"]);
		// 两条都在流式输出：`modified` 各自涨，`editedAt` 不变 —— 顺序必须一动不动。
		const streaming = [
			{ ...older, modified: 9_000 },
			{ ...newer, modified: 5_000 },
		];
		expect(ids(order.sort(scope, streaming, identity))).toEqual(["newer", "older"]);
		// 用户真的在 `older` 里写了东西：这才是唯一的移动理由。
		const edited = [
			{ ...older, modified: 9_000, editedAt: 9_000 },
			{ ...newer, modified: 5_000, editedAt: 200 },
		];
		expect(ids(order.sort(scope, edited, identity))).toEqual(["older", "newer"]);
	});

	it("places a newly created or discovered conversation at the top by its modified time", () => {
		const order = new ConversationOrder();
		const existing = { id: "existing", modified: 100 };
		order.sort(scope, [existing], identity);
		const newConversation = { id: "new", modified: 900 };
		expect(ids(order.sort(scope, [newConversation, existing], identity))).toEqual(["new", "existing"]);
	});

	it("uses the first live session response to replace cached timestamps during page initialization", () => {
		const order = new ConversationOrder();
		const cached = [
			{ id: "a", modified: 200 },
			{ id: "b", modified: 100 },
		];
		order.observe(scope, cached, false);
		expect(ids(order.sort(scope, cached, identity, false))).toEqual(["a", "b"]);
		const live = [
			{ id: "b", modified: 500 },
			{ id: "a", modified: 200 },
		];
		order.observe(scope, live);
		expect(ids(order.sort(scope, live, identity, false))).toEqual(["b", "a"]);
		expect(ids(order.sort(scope, [{ id: "a", modified: 900 }, live[0]], identity))).toEqual(["a", "b"]);
	});

	it("does not replay an old CLI submission after a newer conversation has been messaged", () => {
		const order = new ConversationOrder();
		const cli = { id: "cli", sessionId: "cli-session", modified: 100 };
		const chat = { id: "chat", modified: 200 };
		order.sort(scope, [cli, chat], identity);
		order.promote(scope, cli, "official-submit-1");
		order.promote(scope, chat);
		const version = order.getSnapshot();
		order.promote(scope, cli, "official-submit-1");
		expect(order.getSnapshot()).toBe(version);
		expect(ids(order.sort(scope, [cli, chat], identity))).toEqual(["chat", "cli"]);
	});

	it("notifies page subscribers after a user prompt", () => {
		const order = new ConversationOrder();
		const listener = vi.fn();
		const unsubscribe = order.subscribe(listener);
		order.sort(scope, [{ id: "a", modified: 100 }], identity);
		expect(listener).not.toHaveBeenCalled();
		order.promote(scope, { id: "a" });
		expect(listener).toHaveBeenCalledOnce();
		expect(order.getSnapshot()).toBe(1);
		unsubscribe();
		order.promote(scope, { id: "a" });
		expect(listener).toHaveBeenCalledOnce();
	});

	it("exports persistent session/file keys without ephemeral conversation keys and restores across restarts via hydrate", () => {
		const persistSpy = vi.fn();
		const order1 = new ConversationOrder(persistSpy);
		const older = { id: "c-old", sessionId: "sess-old", sessionFile: "/project/old.jsonl", modified: 100 };
		const newer = { id: "c-new", sessionId: "sess-new", sessionFile: "/project/new.jsonl", modified: 200 };
		order1.sort(scope, [newer, older], identity);
		order1.promote(scope, older);
		expect(persistSpy).toHaveBeenCalledOnce();

		const exported = order1.exportPersistentState();
		expect(exported.version).toBe(1);
		expect(exported.entries.some(([k]) => k.includes("]:conversation:"))).toBe(false);
		expect(exported.entries.some(([k]) => k.includes("]:session:sess-old"))).toBe(true);

		// Simulate a fresh page/app restart with no sessionStorage and equal modified timestamps
		if (typeof sessionStorage !== "undefined") sessionStorage.clear();
		const order2 = new ConversationOrder();
		const listener = vi.fn();
		order2.subscribe(listener);
		const tied = [
			{ ...newer, modified: 200 },
			{ ...older, modified: 200 },
		];
		expect(ids(order2.sort(scope, tied, identity))).toEqual(["c-new", "c-old"]);

		order2.hydrate(exported);
		expect(listener).toHaveBeenCalledOnce();
		expect(ids(order2.sort(scope, tied, identity))).toEqual(["c-old", "c-new"]);
	});

	it("places newly observed history sessions by modified timestamp even after initialization", () => {
		const order = new ConversationOrder();
		const piSession = { id: "pi-1", sessionId: "pi-1", modified: 200 };
		order.observe(scope, [piSession], true);
		const agyNewer = { id: "agy-newer", sessionId: "agy-newer", modified: 500 };
		const agyOlder = { id: "agy-older", sessionId: "agy-older", modified: 100 };
		order.observe(scope, [agyNewer, agyOlder, piSession], true);
		expect(ids(order.sort(scope, [piSession, agyNewer, agyOlder], identity, false))).toEqual([
			"agy-newer",
			"pi-1",
			"agy-older",
		]);
	});

	it("persists session/file aliases when a newly promoted conversation gains its session identity later", () => {
		const persistSpy = vi.fn();
		const order = new ConversationOrder(persistSpy);
		const pending = { id: "c-pending", sessionId: "c-pending" };
		order.observe(scope, [pending], false);
		order.promote(scope, pending, "prompt-1");
		expect(order.exportPersistentState().entries).toEqual([]);

		// Session file & real sessionId arrive in a later snapshot
		order.sort(scope, [{ id: "c-pending", sessionId: "real-sess", sessionFile: "/project/real.jsonl" }], identity);
		expect(persistSpy).toHaveBeenCalledTimes(2);
		const exported = order.exportPersistentState();
		expect(exported.entries.some(([k]) => k.includes("]:session:real-sess"))).toBe(true);
		expect(exported.entries.some(([k]) => k.includes("]:file:/project/real.jsonl"))).toBe(true);
	});

	it("渲染期（sort/remember）学到的别名只打脏标记，不同步写 sessionStorage", () => {
		const writes: string[] = [];
		vi.stubGlobal("sessionStorage", {
			getItem: () => null,
			setItem: (key: string) => writes.push(key),
			removeItem: () => {},
		});
		try {
			const order = new ConversationOrder(() => {});
			const pending = { id: "c-pending", sessionId: "c-pending" };
			order.observe(scope, [pending], false);
			order.promote(scope, pending, "prompt-1");
			// 事件路径：立刻落盘（弹簧出口只负责把内存表写回去）。
			expect(writes.length).toBe(1);

			// 渲染期：历史帧到了，`file:` 别名是这一次才学到的（最常见的「发送时还没有转录路径」）。
			order.sort(scope, [{ id: "c-pending", sessionId: "real", sessionFile: "/project/real.jsonl" }], identity);
			expect(writes.length).toBe(1);

			// debounce 出口才写，且新别名确实落盘了（不是“不写”而是“晚写”）。
			order.persistSessionCacheIfDirty();
			expect(writes.length).toBe(2);
			expect(order.exportPersistentState().entries.some(([k]) => k.includes("]:file:/project/real.jsonl"))).toBe(true);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("排序身份走 session-identity 单源", () => {
	it("universal 裸 token：引擎漏发 sessionId 时，运行行与历史行仍是同一个位置", () => {
		const order = new ConversationOrder();
		const universalScope = conversationOrderScope("all", "/w");
		// 引擎只给 id（= 会话 id），path 也是同一个裸 token（universal 底座就是这种形态）。
		const running = { id: "sess-token", modified: 100 };
		const history = { path: "sess-token", modified: 100 };
		order.sort(universalScope, [running], identity);
		order.promote(universalScope, running);

		// 同一份会话换成历史行表示：置顶必须跟着走（以前私有键表里 `conversation:` ≠ `file:`，会掉下去）。
		const sorted = order.sort(universalScope, [history], identity);
		expect(sorted[0]).toBe(history);
		expect(order.key(universalScope, history)).toBe(order.key(universalScope, running));
	});
});
