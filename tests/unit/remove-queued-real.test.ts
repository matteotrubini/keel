import { describe, expect, it, vi } from "vitest";
import { createConversationStateHandlers } from "../../server/core/runtime/domains/sessions/state.js";
import { ConversationQueues } from "../../server/core/runtime/kernel/conversation/queues.js";

describe("撤回排队消息真的撤 SDK 队列（#1055）", () => {
	it("sync 以 SDK 文本为准并保住旧条目 id", () => {
		const q = new ConversationQueues();
		q.sync("steer", ["a", "b"]);
		const idB = q.entries("steer")[1]!.id;
		q.sync("steer", ["b", "c"]);
		expect(q.texts("steer")).toEqual(["b", "c"]);
		expect(q.entries("steer")[0]!.id).toBe(idB);
	});

	it("clearQueue → 去掉目标 → 其余按原序重新入队", async () => {
		const steer = vi.fn(async () => {});
		const sendUserMessage = vi.fn(async () => {});
		const session: any = {
			clearQueue: () => ({ steering: ["x", "y", "z"], followUp: ["f"] }),
			steer,
			followUp: sendUserMessage,
		};
		const conv: any = { id: "c1", queues: new ConversationQueues() };
		const sent: any[] = [];
		const h = createConversationStateHandlers({
			clientId: "k",
			registry: { get: () => conv, activeConv: () => conv } as any,
			transport: { isClosed: () => false, send: (m: any) => sent.push(m) } as any,
			drafts: {} as any,
			flushSnapshot: () => {},
			sessionOf: () => session,
		});
		await h.removeQueued("steer", "y", 1, "c1");
		expect(steer.mock.calls.map((c: any[]) => c[0])).toEqual(["x", "z"]);
		expect(sendUserMessage.mock.calls.map((c: any[]) => c[0])).toEqual(["f"]);
		expect(sent).toHaveLength(0);
	});

	it("目标已被 SDK 投递时明说，不假装撤成功", async () => {
		const session: any = {
			clearQueue: () => ({ steering: [], followUp: [] }),
			steer: vi.fn(),
			followUp: vi.fn(),
		};
		const conv: any = { id: "c1", queues: new ConversationQueues() };
		const sent: any[] = [];
		const h = createConversationStateHandlers({
			clientId: "k",
			registry: { get: () => conv, activeConv: () => conv } as any,
			transport: { isClosed: () => false, send: (m: any) => sent.push(m) } as any,
			drafts: {} as any,
			flushSnapshot: () => {},
			sessionOf: () => session,
		});
		await h.removeQueued("steer", "gone", 0, "c1");
		expect(sent[0]?.type).toBe("notice");
	});
});
