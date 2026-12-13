import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientRuntime, type ClientRuntimeOptions } from "../../server/core/runtime/app/client-runtime.js";
import type { ClockPort } from "../../server/core/runtime/contracts/ports.js";
import type { SnapshotProductBuilder } from "../../server/core/runtime/domains/snapshots/index.js";
import {
	EVICT_MIN_IDLE_MS,
	MaxOpenConversationsError,
	countOpenConversations,
	countProjectSlots,
	makeRoomForConversation,
	rebindSession,
	type RebindContext,
} from "../../server/core/runtime/domains/sessions/index.js";
import { Conversation, ConversationRegistry } from "../../server/core/runtime/kernel/conversation/index.js";
import type { ServerMessage } from "../../server/protocol.js";

const CWD = "/work/proj-a";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function makeConv(
	registry: ConversationRegistry<Conversation>,
	id: string,
	opts: {
		cwd?: string;
		kind?: "user" | "subagent" | "cli";
		parentId?: string;
		ephemeral?: boolean;
		lastActiveAt?: number;
		running?: boolean;
		sessionFile?: string;
	} = {},
): Conversation {
	const createdAt = opts.lastActiveAt ?? 1_000;
	const conv = new Conversation({
		id,
		clientId: "c1",
		cwd: opts.cwd ?? CWD,
		title: id,
		kind: opts.kind ?? "user",
		createdAt,
		...(opts.parentId ? { parentId: opts.parentId } : {}),
		...(opts.ephemeral ? { ephemeral: true } : {}),
		...(opts.sessionFile ? { sessionFile: opts.sessionFile } : {}),
	});
	if (opts.lastActiveAt !== undefined) conv.touch(opts.lastActiveAt);
	if (opts.running) conv.beginTurn(createdAt);
	registry.add(conv);
	return conv;
}

describe("countOpenConversations / countProjectSlots (#1067)", () => {
	it("按项目统计自动管理的驻留对话，跳过钉住 / 轻量子代理 / 临时对话 / 其它项目", () => {
		const registry = new ConversationRegistry<Conversation>();
		const pinned = new Set<string>(["pinned-1"]);
		makeConv(registry, "u1");
		makeConv(registry, "u2");
		makeConv(registry, "pinned-1");
		makeConv(registry, "sub-1", { kind: "subagent", parentId: "u1" });
		makeConv(registry, "eph-1", { ephemeral: true });
		makeConv(registry, "other-proj", { cwd: "/work/proj-b" });

		const isPinned = (c: Conversation) => pinned.has(c.id);
		expect(countOpenConversations(registry, CWD, isPinned)).toBe(2);
		expect(countProjectSlots(registry, CWD, isPinned, 3)).toBe(5);
	});
});

describe("makeRoomForConversation (#1067)", () => {
	it("默认上限 12：超限后按 lastActiveAt 从旧到新自动收起空闲对话，保留当前/钉住/在跑/冷却期内", () => {
		vi.stubEnv("KEEL_MAX_OPEN_CONVERSATIONS", undefined);
		const now = EVICT_MIN_IDLE_MS + 10_000;
		const registry = new ConversationRegistry<Conversation>();
		const pinned = new Set<string>(["pinned-old"]);
		const close = vi.fn();
		const pushConversations = vi.fn();
		const notice = vi.fn();

		for (let i = 0; i < 15; i++) {
			makeConv(registry, `h-${i}`, { lastActiveAt: i + 1 });
		}
		makeConv(registry, "pinned-old", { lastActiveAt: 0 });
		makeConv(registry, "streaming-old", { lastActiveAt: 0, running: true });
		makeConv(registry, "fresh-idle", { lastActiveAt: now - 1_000 });
		makeConv(registry, "active-old", { lastActiveAt: 0 });
		registry.activate("active-old");

		// 自动占名额共 15 (h-0..14) + 1 (streaming-old) + 1 (fresh-idle) + 1 (active-old) = 18 个（pinned-old 不占）
		// 腾出 1 个名额给新对话：18 + 1 > 12 → 需收起 7 个（h-0..h-6）
		const ok = makeRoomForConversation(
			{
				registry,
				sessions: { close },
				frames: { pushConversations },
				notice,
				env: { now: () => now, pinned: (c) => pinned.has(c.id) },
			},
			CWD,
			1,
			false,
		);

		expect(ok).toBe(true);
		expect(close.mock.calls.map((c) => c[0])).toEqual(["h-0", "h-1", "h-2", "h-3", "h-4", "h-5", "h-6"]);
		expect(registry.has("pinned-old")).toBe(true);
		expect(registry.has("streaming-old")).toBe(true);
		expect(registry.has("fresh-idle")).toBe(true);
		expect(registry.has("active-old")).toBe(true);
		expect(notice).toHaveBeenCalledWith("info", expect.stringContaining("12"), expect.any(String));
		expect(pushConversations).toHaveBeenCalledTimes(1);
	});

	it("KEEL_MAX_OPEN_CONVERSATIONS 覆盖上限，且无法腾出足够名额时返回 false", () => {
		vi.stubEnv("KEEL_MAX_OPEN_CONVERSATIONS", "2");
		const now = EVICT_MIN_IDLE_MS + 10_000;
		const registry = new ConversationRegistry<Conversation>();
		const close = vi.fn();

		makeConv(registry, "c1", { lastActiveAt: 1, running: true });
		makeConv(registry, "c2", { lastActiveAt: now - 1_000 });
		registry.activate("c2");

		const ok = makeRoomForConversation({ registry, sessions: { close }, env: { now: () => now } }, CWD, 1, false);
		expect(ok).toBe(false);
		expect(close).not.toHaveBeenCalled();
	});

	it("retainFinishedConversations 打开时不自动收起已结束对话", () => {
		vi.stubEnv("KEEL_MAX_OPEN_CONVERSATIONS", "2");
		const now = EVICT_MIN_IDLE_MS + 10_000;
		const registry = new ConversationRegistry<Conversation>();
		const close = vi.fn();

		makeConv(registry, "c1", { lastActiveAt: 1 });
		makeConv(registry, "c2", { lastActiveAt: 2 });
		registry.activate("c2");

		const ok = makeRoomForConversation(
			{ registry, sessions: { close }, env: { now: () => now, keepsFinished: () => true } },
			CWD,
			1,
			false,
		);
		expect(ok).toBe(false);
		expect(close).not.toHaveBeenCalled();
	});
});

describe("rebindSession & ClientRuntime.handlers().newChat 接线 (#1067)", () => {
	it("rebindSession 满员且无法收起时抛 MaxOpenConversationsError 且不建候选", async () => {
		vi.stubEnv("KEEL_MAX_OPEN_CONVERSATIONS", "1");
		const registry = new ConversationRegistry<Conversation>();
		makeConv(registry, "cur", { lastActiveAt: 1_000, running: true });
		registry.activate("cur");
		const ensure = vi.fn(async () => ({}));
		const close = vi.fn();
		const ctx: RebindContext = {
			registry,
			sessions: { ensure, close },
			frames: { flush: vi.fn() },
			createConversation: (init) => makeConv(registry, "cand", { cwd: init.cwd }),
			shouldRetainPrevious: () => true,
			makeRoom: (cwd, needed, activeWillBeFreed) =>
				makeRoomForConversation({ registry, sessions: { close } }, cwd, needed, activeWillBeFreed),
		};

		await expect(rebindSession(ctx, { cwd: CWD })).rejects.toBeInstanceOf(MaxOpenConversationsError);
		expect(ensure).not.toHaveBeenCalled();
		expect(registry.has("cand")).toBe(false);
	});

	it("ClientRuntime.newChat 在超过 KEEL_MAX_OPEN_CONVERSATIONS 后自动收起最旧空闲对话并阻止无名额创建", async () => {
		vi.stubEnv("KEEL_MAX_OPEN_CONVERSATIONS", "2");
		let now = EVICT_MIN_IDLE_MS + 50_000;
		const sent: ServerMessage[] = [];
		const clock: ClockPort = { now: () => now, after: () => () => {} };
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: CWD,
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: { send: (m) => void sent.push(m), isClosed: () => false },
			builders: { product: () => ({}) as never } as unknown as SnapshotProductBuilder,
		} as ClientRuntimeOptions);

		const c1 = runtime.createConversation({ cwd: CWD, sessionFile: "/s/1.jsonl", createdAt: 100 });
		c1.touch(100);
		runtime.surface().conversations().markListed(c1.id);
		runtime.surface().conversations().markPrompted(c1.id);

		const c2 = runtime.createConversation({ cwd: CWD, sessionFile: "/s/2.jsonl", createdAt: now - 10_000 });
		c2.touch(now - 10_000);
		runtime.surface().conversations().markListed(c2.id);
		runtime.surface().conversations().markPrompted(c2.id);

		// c1 已超过 2 分钟冷却期，c2 在 10s 前激活且 prompted（会被 retain），newChat 会触发 LRU 收起 c1
		const ok = await runtime.handlers().newChat();
		expect(ok).toBe(true);
		expect(runtime.registry.has(c1.id)).toBe(false);
		expect(runtime.registry.has(c2.id)).toBe(true);

		// 现在 active(新建空白被设为 non-blank? 带上 sessionFile 让下次 newChat 不复用空白) 与 c2 都在冷却期内
		const active = runtime.registry.activeConv()!;
		runtime.registry.bindSessionFile(active.id, "/s/3.jsonl");
		runtime.surface().conversations().markListed(active.id);
		runtime.surface().conversations().markPrompted(active.id);
		sent.length = 0;

		const blocked = await runtime.handlers().newChat();
		expect(blocked).toBe(false);
		expect(sent.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});
});
