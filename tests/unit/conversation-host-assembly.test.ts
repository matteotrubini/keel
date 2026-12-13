import { describe, expect, it } from "vitest";
import {
	createConversationHost,
	createMemoryStore,
	type ConversationRecord,
} from "../../server/core/conversation/index.js";

function record(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
	return {
		schemaVersion: 1,
		id: "conv-1",
		title: "装配探针",
		scope: "proj-a",
		cwd: "/work/proj-a",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		messages: [],
		provenance: { engine: "pi" },
		...overrides,
	};
}

describe("宿主装配（I9：20 行内能装起来）", () => {
	it("不传任何端口也能构造、能查列表、dump 如实反映默认实现", async () => {
		const host = createConversationHost();
		await expect(host.list()).resolves.toEqual([]);
		await expect(host.engines()).resolves.toEqual([]);

		const dump = host.dump();
		expect(dump.ports).toEqual({
			store: "default:memory",
			locator: "default:default",
			engines: "default:catalog",
			files: "default:memory",
			digest: "default:default",
			bundle: "default:default",
		});
		expect(dump.engines).toEqual([]);
		await host.dispose();
	});

	it("注入 store 后 dump 标 custom，append 保证时间单调并广播 saved", async () => {
		const store = createMemoryStore([record()]);
		const host = createConversationHost({ ports: { store } });
		expect(host.dump().ports.store).toBe("custom");

		const events: string[] = [];
		host.on("saved", (payload) => events.push(payload.id));

		const next = await host.append("conv-1", [
			{ id: "m1", role: "user", at: 1, blocks: [{ type: "text", text: "第一条" }] },
			{ id: "m2", role: "assistant", at: 1, blocks: [{ type: "text", text: "第二条" }] },
		]);
		expect(next.messages.map((message) => message.at)).toEqual([1_700_000_000_001, 1_700_000_000_002]);
		expect(events).toEqual(["conv-1"]);

		const reloaded = await host.get("conv-1");
		expect(reloaded?.messages).toHaveLength(2);
		await host.dispose();
	});

	it("dispose 之后拒绝服务，订阅被清空", async () => {
		const host = createConversationHost();
		let called = 0;
		host.on("saved", () => {
			called += 1;
		});
		await host.dispose();
		await expect(host.list()).rejects.toThrow(/disposed/);
		expect(called).toBe(0);
	});

	it("同一会话的并发 append 串行化，不丢消息", async () => {
		const store = createMemoryStore([record()]);
		const host = createConversationHost({ ports: { store } });
		await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				host.append("conv-1", [
					{
						id: `m${index}`,
						role: "user",
						at: 1_700_000_000_500 + index,
						blocks: [{ type: "text", text: String(index) }],
					},
				]),
			),
		);
		const reloaded = await host.get("conv-1");
		expect(reloaded?.messages).toHaveLength(8);
		await host.dispose();
	});
});
