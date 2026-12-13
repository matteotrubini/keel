import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	acceptsTurns,
	Conversation,
	ConversationRegistry,
} from "../../server/core/runtime/kernel/conversation/index.js";
import {
	createSessionEntityHandlers,
	type SessionEntityOptions,
} from "../../server/core/runtime/domains/sessions/index.js";
import type { RebindRequest, RebindResult } from "../../server/core/runtime/domains/sessions/rebind.js";
import type { ServerMessage } from "../../server/protocol.js";

/**
 * #1040：同一份转录被重复打开时，不能再各自建一条对话把前一条的 `sessionFile` 顶掉。
 * 这里只压「按文件的在飞表」：两个 `switchSession` 同时进，重绑只跑一次。
 */

interface Harness {
	handlers: ReturnType<typeof createSessionEntityHandlers>;
	registry: ConversationRegistry<Conversation>;
	notices: ServerMessage[];
	progress: Array<{ kind: string; target: string; phase: string; text: string; textEn: string }>;
	rebindRequests: RebindRequest[];
	/** 让在飞的重绑真的能卡住，模拟“查空 → 重绑”之间的读盘窗口。 */
}

function makeHarness(overrides: Partial<SessionEntityOptions> = {}): Harness {
	const registry = new ConversationRegistry<Conversation>();
	const notices: ServerMessage[] = [];
	const progress: Harness["progress"] = [];
	const rebindRequests: RebindRequest[] = [];
	let seed = 0;
	const options: SessionEntityOptions = {
		registry,
		frames: {
			flush: () => {},
			pushSessions: () => {},
			pushProjects: () => {},
			pushConversations: () => {},
		},
		cwd: () => "/work",
		notice: (level, text, textEn) => void notices.push({ type: "notice", level, text, textEn } as ServerMessage),
		progress: (kind, target, phase, text, textEn) => void progress.push({ kind, target, phase, text, textEn }),
		rebind: async (request: RebindRequest): Promise<RebindResult> => {
			rebindRequests.push(request);
			// 重绑原语的真实语义：候选对话按同一份 sessionFile 建出来（registry.add 会 fail-closed）。
			const conversation = new Conversation({
				id: `c-${++seed}`,
				clientId: "client-1",
				cwd: request.cwd,
				kind: "user",
				createdAt: 1,
				sessionFile: request.sessionFile,
			});
			registry.add(conversation);
			registry.activate(conversation.id);
			// 模拟“建会话”耗时：没有在飞表时，第二个请求会在这个窗口里查空并再建一条。
			await new Promise((done) => setTimeout(done, 20));
			return { conversation };
		},
		...overrides,
	};
	return { handlers: createSessionEntityHandlers(options), registry, notices, progress, rebindRequests };
}

/** `switchSession` 会先把路径 `resolve()` 掉，索引键按绝对路径算。 */
const FILE = resolve("/s/a.jsonl");

describe("#1040 · 同一份转录的并发打开只建一条对话", () => {
	it("两个 switchSession 同时在飞：重绑只跑一次", async () => {
		const h = makeHarness();
		await Promise.all([h.handlers.switchSession(FILE), h.handlers.switchSession(FILE)]);
		expect(h.rebindRequests).toHaveLength(1);
		expect(h.registry.size()).toBe(1);
		expect(h.registry.bySessionFile(FILE)?.meta.id).toBe("c-1");
		expect(h.notices.filter((m) => m.type === "notice" && m.level === "error")).toEqual([]);
	});

	it("先开后开（串行）也是复用同一行，不新建", async () => {
		const h = makeHarness();
		await h.handlers.switchSession(FILE);
		await h.handlers.switchSession(FILE);
		expect(h.rebindRequests).toHaveLength(1);
		expect(h.registry.size()).toBe(1);
	});

	it("旧对话还活着时新候选会被 fail-closed 挡住（不是静默顶掉）", async () => {
		const h = makeHarness();
		await h.handlers.switchSession(FILE);
		const holder = h.registry.bySessionFile(FILE);
		expect(holder?.meta.sessionFile).toBe(FILE);
		// 直接绕过复用去建第二条：内核直接拒绝，旧对话的 sessionFile 原封不动。
		expect(() =>
			h.registry.add(
				new Conversation({
					id: "c-dup",
					clientId: "client-1",
					cwd: "/work",
					kind: "user",
					createdAt: 2,
					sessionFile: FILE,
				}),
			),
		).toThrow(/already held by conversation/);
		expect(h.registry.get(holder!.meta.id)?.meta.sessionFile).toBe(FILE);
	});
});

describe("过户失败不回落打开（跨 runtime 单写者）", () => {
	const owner = { title: "别处的对话", isStreaming: false, clientId: "client-b", conversationId: "c-b" };

	it("对方仍持有：fail-closed，不再 rebind 第二份", async () => {
		const h = makeHarness({ findSessionOwner: () => owner, takeOverElsewhere: async () => false });
		await h.handlers.switchSession(FILE);

		expect(h.rebindRequests).toHaveLength(0);
		expect(h.progress).toContainEqual(expect.objectContaining({ kind: "session", phase: "error" }));
		expect(h.notices.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});

	it("对方已消失：确认无持有者后才允许正常打开", async () => {
		let calls = 0;
		const h = makeHarness({
			findSessionOwner: () => (calls++ === 0 ? owner : undefined),
			takeOverElsewhere: async () => false,
		});
		await h.handlers.switchSession(FILE);

		expect(h.rebindRequests).toHaveLength(1);
		expect(h.registry.bySessionFile(FILE)).toBeTruthy();
	});

	it("过户成功但本页没接上：fail-closed，不静默再开一份", async () => {
		const h = makeHarness({ findSessionOwner: () => owner, takeOverElsewhere: async () => true });
		await h.handlers.switchSession(FILE);

		expect(h.rebindRequests).toHaveLength(0);
		expect(h.progress).toContainEqual(expect.objectContaining({ kind: "session", phase: "error" }));
	});

	it("本页已经持有：先复用，不再去对方那里过户", async () => {
		let targetOwner: typeof owner | undefined;
		let takeovers = 0;
		const h = makeHarness({
			findSessionOwner: () => targetOwner,
			takeOverElsewhere: async () => {
				takeovers += 1;
				return false;
			},
		});
		await h.handlers.switchSession(FILE);
		targetOwner = owner;
		await h.handlers.switchSession(FILE);

		expect(takeovers).toBe(0);
		expect(h.rebindRequests).toHaveLength(1);
	});

	it("过户抛错：也给终止帧，不回落打开", async () => {
		const h = makeHarness({
			findSessionOwner: () => owner,
			takeOverElsewhere: async () => {
				throw new Error("boom");
			},
		});
		await h.handlers.switchSession(FILE);

		expect(h.rebindRequests).toHaveLength(0);
		expect(h.progress).toContainEqual(expect.objectContaining({ kind: "session", phase: "error" }));
		expect(h.notices.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});
});
