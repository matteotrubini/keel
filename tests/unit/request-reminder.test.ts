import { describe, expect, it } from "vitest";
import {
	createRequestReminderExtension,
	REQUEST_REMINDER_EXTENSION_NAME,
	type RequestReminder,
} from "../../server/core/runtime/adapters/sdk/request-reminder.js";

/**
 * 每轮尾部提醒的通道本身（`context` 钩子）。
 *
 * 守三件事：**追加在尾部**（前缀逐字不变，缓存照旧命中）、**空返回 = 不动消息列表**、
 * **提醒抛错 = fail-open**（锦上添花的东西不许把一轮请求拖下水）。
 */
type Handler = (event: { type: "context"; messages: unknown[] }) => { messages: unknown[] } | undefined;

function mount(reminder: RequestReminder | undefined) {
	const handlers: Handler[] = [];
	const ext = createRequestReminderExtension(() => reminder) as unknown as {
		factory: (pi: { on: (event: string, handler: Handler) => void }) => void;
	};
	ext.factory({ on: (event, handler) => (event === "context" ? handlers.push(handler) : undefined) });
	expect(handlers).toHaveLength(1);
	return handlers[0];
}

const messages = [
	{ role: "user", content: "改登录", timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "好" }], timestamp: 2 },
];

describe("request reminder（每轮尾部提醒）", () => {
	it("扩展名固定且隐藏（不出现在用户可见的扩展列表里）", () => {
		const ext = createRequestReminderExtension(() => undefined) as { name?: string; hidden?: boolean };
		expect(ext.name).toBe(REQUEST_REMINDER_EXTENSION_NAME);
		expect(ext.hidden).toBe(true);
	});

	it("有文案 → 作为最后一条 system 消息追加，前面的消息逐字不动", () => {
		const handler = mount(() => "  [claims] a.ts  ");
		const before = messages.map((m) => ({ ...m }));
		const out = handler({ type: "context", messages });
		expect(out?.messages).toHaveLength(3);
		expect(out?.messages.slice(0, 2)).toEqual(before);
		const tail = out?.messages[2] as { role: string; content: string; timestamp: number };
		expect(tail.role).toBe("system");
		expect(tail.content).toBe("[claims] a.ts");
		expect(typeof tail.timestamp).toBe("number");
	});

	it("空文案 / 没有端口 → 返回 undefined（这一轮不改消息列表）", () => {
		expect(mount(() => "")({ type: "context", messages })).toBeUndefined();
		expect(mount(() => "   \n ")({ type: "context", messages })).toBeUndefined();
		expect(mount(undefined)({ type: "context", messages })).toBeUndefined();
	});

	it("提醒自己抛错 → fail-open（宁可不提醒，也不能中断一轮请求）", () => {
		const handler = mount(() => {
			throw new Error("boom");
		});
		expect(handler({ type: "context", messages })).toBeUndefined();
	});

	it("拿到的是这一轮的请求投影（宿主据此现算，例如数本对话改过哪些文件）", () => {
		let seen: readonly unknown[] = [];
		const handler = mount((input) => {
			seen = input.messages;
			return "ok";
		});
		handler({ type: "context", messages });
		expect(seen).toEqual(messages);
	});
});
