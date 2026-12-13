import { describe, expect, it, vi } from "vitest";
import { conversationCommunication } from "../../server/core/runtime/conversation-communication.js";
import { createCommunicationHost } from "../../server/core/runtime/app/communication-host.js";

/**
 * `communicate`（跨对话协作）的宿主边界。
 *
 * 盯住四件事，而不是实现细节：
 * - 地址只认「运行时里真有的对话」：`parent` / `root` / id，别的一律找不到；
 * - 项目边界按**父链根**算（子代理工作树仍属同一项目），跨项目由内核单例直接拒；
 * - 投递只走唯一喂轮出口（`noteConversation`），压缩门关着时如实回 `queued`（消息留收件箱）；
 * - `escalate` 把问题交给用户，取消/超时也如实结算，绝不留永不 settle 的 Promise。
 */

interface FakeConv {
	id: string;
	meta: { id: string; cwd: string; title: string; kind: string; parentId?: string; botId?: string };
	compaction: unknown;
	acceptsTurns: boolean;
}

const conv = (over: Partial<FakeConv> & { id: string; cwd?: string }): FakeConv => ({
	id: over.id,
	meta: {
		id: over.id,
		cwd: over.cwd ?? "/proj",
		title: over.meta?.title ?? over.id,
		kind: over.meta?.kind ?? "user",
		...(over.meta?.parentId ? { parentId: over.meta.parentId } : {}),
		...(over.meta?.botId ? { botId: over.meta.botId } : {}),
	},
	compaction: over.compaction ?? null,
	acceptsTurns: over.acceptsTurns ?? true,
});

function hostOf(convs: FakeConv[], over: { askUser?: ReturnType<typeof vi.fn> } = {}) {
	const notes: { id: string; text: string }[] = [];
	const registry = {
		get: (id: string) => convs.find((c) => c.id === id),
		list: () => convs,
	};
	const runtime = {
		registry,
		noteConversation: vi.fn(async (id: string, text: string) => {
			notes.push({ id, text });
		}),
	};
	const bundle = createCommunicationHost({
		runtime: () => runtime as never,
		askUser: (over.askUser ?? vi.fn(async () => [])) as never,
	});
	const endpoint = (id: string) => bundle.endpointOf(convs.find((c) => c.id === id) as never);
	return { host: bundle.host, endpoint, notes, runtime };
}

describe("communicate 宿主：地址与项目边界", () => {
	it("parent / root / id 只解析到运行时里真有的对话", () => {
		const parent = conv({ id: "p1" });
		const child = conv({ id: "c1", meta: { id: "c1", cwd: "/proj", title: "c1", kind: "subagent", parentId: "p1" } });
		const grand = conv({
			id: "g1",
			meta: { id: "g1", cwd: "/proj", title: "g1", kind: "subagent", parentId: "c1" },
		});
		const { host } = hostOf([parent, child, grand]);
		expect(host.resolveTarget?.("c1", "parent")?.id).toBe("p1");
		expect(host.resolveTarget?.("g1", "root")?.id).toBe("p1");
		expect(host.resolveTarget?.("c1", "p1")?.id).toBe("p1");
		expect(host.resolveTarget?.("c1", "nope")).toBeUndefined();
		expect(host.resolveTarget?.("c1", "root")?.id).toBe("p1");
	});

	it("项目边界沿父链走到根（子代理工作树仍算同一项目）", () => {
		const parent = conv({ id: "p1", cwd: "/proj" });
		const child = conv({
			id: "c1",
			meta: { id: "c1", cwd: "/proj/.wt/feature", title: "c1", kind: "subagent", parentId: "p1" },
		});
		const { host } = hostOf([parent, child]);
		expect(host.projectKey?.(host.resolveTarget?.("c1", "self")!)).toBe(
			host.projectKey?.(host.resolveTarget?.("c1", "parent")!),
		);
	});

	it("跨项目直接拒绝（内核单例判，不靠工具自觉）", async () => {
		const a = conv({ id: "a", cwd: "/proj-a" });
		const b = conv({ id: "b", cwd: "/proj-b" });
		const { host, endpoint, runtime } = hostOf([a, b]);
		await expect(
			conversationCommunication.communicate(host, endpoint("a"), "send", { to: "b", message: "hi" }),
		).rejects.toThrow(/Cross-project/);
		expect(runtime.noteConversation).not.toHaveBeenCalled();
	});

	it("listRecipients 只列能发的对话", () => {
		const a = conv({ id: "a", cwd: "/proj-a" });
		const b = conv({ id: "b", cwd: "/proj-b" });
		const gone = conv({ id: "c", cwd: "/proj-a", acceptsTurns: false });
		const { host, endpoint } = hostOf([a, b, gone]);
		const list = host.listRecipients?.(endpoint("a")) ?? [];
		expect(list.map((r) => r.id)).toEqual(["a"]);
	});
});

describe("communicate 宿主：投递", () => {
	it("门开时投进唯一喂轮出口，并把发送方写进消息头", async () => {
		const a = conv({ id: "a" });
		const b = conv({ id: "b" });
		const { host, endpoint, notes } = hostOf([a, b]);
		const res = await conversationCommunication.communicate(host, endpoint("a"), "send", {
			to: "b",
			message: "构建挂了",
		});
		expect(res).toMatchObject({ status: "delivered" });
		expect(notes).toHaveLength(1);
		expect(notes[0]!.id).toBe("b");
		expect(notes[0]!.text).toContain("构建挂了");
		expect(notes[0]!.text).toContain('"address":"a"');
	});

	it("压缩门关着：回 queued，消息留在收件箱，不假装送达", async () => {
		const a = conv({ id: "a" });
		const b = conv({ id: "b", compaction: { phase: "running" } });
		const { host, endpoint, notes } = hostOf([a, b]);
		const res = await conversationCommunication.communicate(host, endpoint("a"), "send", {
			to: "b",
			message: "稍后看",
		});
		expect(res).toMatchObject({ status: "queued" });
		expect(notes).toHaveLength(0);
		// 收件箱里还在，对方下一轮 read 取得到。
		const read = (await conversationCommunication.communicate(host, endpoint("b"), "read", {})) as {
			messages: unknown[];
		};
		expect(read.messages).toHaveLength(1);
	});

	it("对话没了就如实失败", async () => {
		const a = conv({ id: "a" });
		const { host, endpoint } = hostOf([a]);
		await expect(
			conversationCommunication.communicate(host, endpoint("a"), "send", { to: "ghost", message: "hi" }),
		).rejects.toThrow(/target not found/i);
	});
});

describe("communicate 宿主：escalate 交给用户", () => {
	it("升级后问题进问卷，答案结算回 pending question", async () => {
		const askUser = vi.fn(async () => [{ questionId: "q1", selected: ["yes"] }]);
		const a = conv({ id: "a" });
		const b = conv({ id: "b" });
		const { host, endpoint } = hostOf([a, b], { askUser });
		const pending = conversationCommunication.communicate(host, endpoint("a"), "request", {
			to: "b",
			message: "要不要发布？",
			timeoutSeconds: 5,
		});
		// 目标侧把请求升级给用户
		const incoming = conversationCommunication.incomingRequests(endpoint("b"));
		expect(incoming).toHaveLength(1);
		await conversationCommunication.communicate(host, endpoint("b"), "escalate", {
			requestId: incoming[0]!.requestId,
		});
		expect(askUser).toHaveBeenCalledTimes(1);
		const result = await pending;
		expect(result).toMatchObject({ requestId: incoming[0]!.requestId });
	});
});
