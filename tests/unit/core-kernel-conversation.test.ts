import { describe, expect, it } from "vitest";
import {
	acceptsTurns,
	canTransition,
	Conversation,
	ConversationPhaseError,
	ConversationQueues,
	ConversationRegistry,
	normalizeTitle,
	transition,
} from "../../server/core/runtime/kernel/conversation/index.js";
import { DEFAULT_CONV_TITLE } from "../../server/agent-formatters.js";

const at = (ms: number) => ms;

function makeConv(id = "c1", extra: { sessionFile?: string; title?: string } = {}) {
	return new Conversation({
		id,
		clientId: "client-1",
		cwd: "/work",
		kind: "user",
		createdAt: 1_000,
		title: extra.title,
		sessionFile: extra.sessionFile,
	});
}

describe("kernel/conversation · 相位状态机", () => {
	it("允许的迁移表之外一律拒绝", () => {
		expect(canTransition("idle", "running")).toBe(true);
		expect(canTransition("running", "idle")).toBe(true);
		expect(canTransition("idle", "retiring")).toBe(true);
		expect(canTransition("running", "retiring")).toBe(true);
		expect(canTransition("retiring", "retired")).toBe(true);
		expect(canTransition("retiring", "idle")).toBe(false);
		expect(canTransition("retired", "idle")).toBe(false);
		expect(canTransition("idle", "retired")).toBe(false);
		expect(() => transition("retired", "running")).toThrow(ConversationPhaseError);
		expect(transition("idle", "idle")).toBe("idle");
	});

	it("退役即 fail-closed：retiring 之后不再接回合", () => {
		expect(acceptsTurns("idle")).toBe(true);
		expect(acceptsTurns("running")).toBe(true);
		expect(acceptsTurns("retiring")).toBe(false);
		expect(acceptsTurns("retired")).toBe(false);
	});
});

describe("kernel/conversation · 聚合不变量", () => {
	it("开/收回合，且触碰 lastActiveAt", () => {
		const conv = makeConv();
		expect(conv.acceptsTurns).toBe(true);
		conv.beginTurn(at(2_000));
		expect(conv.phase).toBe("running");
		expect(conv.meta.lastActiveAt).toBe(2_000);
		conv.endTurn(at(3_000));
		expect(conv.phase).toBe("idle");
		expect(conv.meta.lastActiveAt).toBe(3_000);
	});

	it("物化（打开已关闭的历史会话）不算编辑：lastEditedAt 只在用户真的写了东西时写", () => {
		// 重新打开一份旧转录 = 新建对话对象 + createdAt=now，但那不是「这份转录刚被编辑过」。
		const conv = makeConv("c9", { sessionFile: "/sessions/old.jsonl" });
		expect(conv.meta.lastActiveAt).toBe(1_000); // 驻留/腾位判据：物化即算活跃
		expect(conv.meta.lastEditedAt).toBeUndefined(); // 左栏的「修改时间」：打开不是编辑
		conv.rename("新标题"); // 不带时间的改名也不动编辑时间
		expect(conv.meta.lastEditedAt).toBeUndefined();
		conv.beginTurn(at(2_000));
		expect(conv.meta.lastEditedAt).toBe(2_000);
		// 回合收尾只推进活跃时间：它是引擎把话说完了，不是用户编辑。
		// 若这里也写 lastEditedAt，多个对话同时跑时每个回合结束都把那一行顶到最上面。
		conv.endTurn(at(3_000));
		expect(conv.meta.lastActiveAt).toBe(3_000);
		expect(conv.meta.lastEditedAt).toBe(2_000);
	});

	it("退役后开回合直接抛，且排队被清空", () => {
		const conv = makeConv();
		conv.queues.enqueue("steer", "排队中的消息");
		conv.retire();
		expect(conv.phase).toBe("retiring");
		expect(conv.queues.total()).toBe(0);
		expect(conv.acceptsTurns).toBe(false);
		expect(() => conv.beginTurn(5_000)).toThrow(/cannot start a turn in phase retiring/);
		conv.finishRetire();
		expect(conv.phase).toBe("retired");
		// 重复退役幂等：重入的清理路径不该因为“已经退役”而抛。
		conv.finishRetire();
		expect(conv.phase).toBe("retired");
	});

	it("标题归一：空白回到默认标题", () => {
		expect(normalizeTitle("  修 bug  ")).toBe("修 bug");
		expect(normalizeTitle("")).toBe(DEFAULT_CONV_TITLE);
		expect(normalizeTitle(undefined)).toBe(DEFAULT_CONV_TITLE);
		const conv = makeConv("c9", { title: "  " });
		expect(conv.meta.title).toBe(DEFAULT_CONV_TITLE);
		conv.rename("  新标题 ");
		expect(conv.meta.title).toBe("新标题");
		conv.rename("");
		expect(conv.meta.title).toBe(DEFAULT_CONV_TITLE);
	});
});

describe("kernel/conversation · 两条排队", () => {
	it("按 kind 分开持有，出队保序", () => {
		const q = new ConversationQueues();
		q.enqueue("steer", "s1");
		q.enqueue("steer", "s2");
		q.enqueue("followUp", "f1");
		expect(q.texts("steer")).toEqual(["s1", "s2"]);
		expect(q.texts("followUp")).toEqual(["f1"]);
		expect(q.total()).toBe(3);
		expect(q.take("steer").map((e) => e.text)).toEqual(["s1", "s2"]);
		expect(q.texts("steer")).toEqual([]);
		expect(q.texts("followUp")).toEqual(["f1"]);
	});

	it("按 id / 文本 / 下标删除，删不到时不动队列", () => {
		const q = new ConversationQueues();
		const first = q.enqueue("steer", "a");
		q.enqueue("steer", "b");
		q.enqueue("steer", "c");
		expect(q.remove("steer", { id: first.id })?.text).toBe("a");
		expect(q.texts("steer")).toEqual(["b", "c"]);
		// 下标与文本不一致时按文本删（queue-utils.removeQueuedEntry 的历史语义，单源不改）。
		expect(q.remove("steer", { index: 0, text: "c" })?.text).toBe("c");
		expect(q.texts("steer")).toEqual(["b"]);
		expect(q.remove("steer", { index: 5 })).toBeUndefined();
		expect(q.remove("steer", { text: "b" })?.text).toBe("b");
		expect(q.size("steer")).toBe(0);
	});

	it("clear 支持单条与全部", () => {
		const q = new ConversationQueues();
		q.enqueue("steer", "a");
		q.enqueue("followUp", "b");
		q.clear("steer");
		expect(q.total()).toBe(1);
		q.clear();
		expect(q.total()).toBe(0);
	});

	it("结构化快照保留图片与附件，queue_update 只校准文本和顺序", () => {
		const q = new ConversationQueues();
		const imageA = [{ attachmentHash: "a".repeat(64), mimeType: "image/png" }];
		const imageB = [{ attachmentHash: "b".repeat(64), mimeType: "image/png" }];
		q.enqueue("steer", "继续", {
			images: imageA,
			attachments: [{ path: "", name: "a.png", attachmentHash: imageA[0]!.attachmentHash }],
		});
		q.enqueue("steer", "继续", {
			images: imageB,
			attachments: [{ path: "", name: "b.png", attachmentHash: imageB[0]!.attachmentHash }],
		});
		expect(q.view().entries.steering.map((entry) => entry.attachments?.[0]?.name)).toEqual(["a.png", "b.png"]);

		expect(q.reconcile("steer", ["继续"])).toBe(true);
		expect(q.view().entries.steering[0]?.attachments?.[0]?.name).toBe("b.png");
		expect(q.view().steering).toEqual(["继续"]);
	});

	it("队列快照防御性剥离旧条目中的 base64", () => {
		const q = new ConversationQueues();
		q.enqueue("steer", "旧图片", {
			attachments: [
				{
					path: "",
					name: "legacy.png",
					imageData: "AAA",
					fileData: "BBB",
					attachmentHash: "a".repeat(64),
				} as never,
			],
		});
		const attachment = q.view().entries.steering[0]?.attachments?.[0];
		expect(attachment).toMatchObject({ name: "legacy.png", attachmentHash: "a".repeat(64) });
		expect(attachment).not.toHaveProperty("imageData");
		expect(attachment).not.toHaveProperty("fileData");
	});

	it("逐条重投期间缓存中间 queue_update，完成后按完整幸存序列对账", () => {
		const q = new ConversationQueues();
		for (const name of ["a.png", "b.png", "c.png"]) {
			const attachmentHash = name.padEnd(64, "0");
			q.enqueue("steer", "继续", {
				images: [{ attachmentHash, mimeType: "image/png" }],
				attachments: [{ path: "", name, attachmentHash }],
			});
		}
		const middle = q.entries("steer")[1]!;
		q.remove("steer", { id: middle.id });
		const survivors = [...q.entries("steer")];

		q.beginRewrite();
		q.reconcile("steer", []);
		q.replace("steer", survivors);
		q.reconcile("steer", ["继续"]);
		q.reconcile("steer", ["继续", "继续"]);
		expect(q.endRewrite()).toBe(false);

		expect(q.view().entries.steering.map((entry) => entry.attachments?.[0]?.name)).toEqual(["a.png", "c.png"]);
	});

	it("confirmQueued 认领 queue_update 新建的同文条目并补全载荷，不重复入队", () => {
		const q = new ConversationQueues();
		const imageA = [{ attachmentHash: "a".repeat(64), mimeType: "image/png" }];
		const imageB = [{ attachmentHash: "b".repeat(64), mimeType: "image/png" }];

		q.reconcile("steer", ["sad"]);
		const reconciledId = q.entries("steer")[0]!.id;
		const confirmed = q.confirmQueued("steer", "sad", {
			images: imageA,
			attachments: [{ path: "", name: "a.png", attachmentHash: imageA[0]!.attachmentHash }],
		});
		expect(q.entries("steer")).toHaveLength(1);
		expect(confirmed.id).toBe(reconciledId);
		expect(confirmed.images).toEqual(imageA);
		expect(confirmed.attachments?.[0]?.name).toBe("a.png");

		// 同文第二条经过 reconcile 后再 confirmQueued，不会重复认领第一条
		q.reconcile("steer", ["sad", "sad"]);
		const secondConfirmed = q.confirmQueued("steer", "sad", { images: imageB });
		expect(q.entries("steer")).toHaveLength(2);
		expect(secondConfirmed.id).not.toBe(reconciledId);
		expect(q.entries("steer").map((entry) => entry.images)).toEqual([imageA, imageB]);

		// 未经 reconcile 时，confirmQueued 兜底新建入队
		q.confirmQueued("followUp", "直接入队");
		expect(q.entries("followUp")).toHaveLength(1);
		expect(q.entries("followUp")[0]?.text).toBe("直接入队");
	});

	it("registerPending 旁路登记在 reconcile 到达瞬间绑定 clientId 与附件，confirmQueued 不重复", () => {
		const q = new ConversationQueues();
		const imageA = [{ attachmentHash: "c".repeat(64), mimeType: "image/png" }];
		const token = q.registerPending("steer", "sad", {
			clientId: "cli-123",
			images: imageA,
			attachments: [{ path: "", name: "c.png", attachmentHash: imageA[0]!.attachmentHash }],
		});

		expect(q.reconcile("steer", ["sad"])).toBe(true);
		const view = q.view();
		expect(view.entries.steering).toHaveLength(1);
		expect(view.entries.steering[0]).toMatchObject({
			clientId: "cli-123",
			text: "sad",
		});
		expect(view.entries.steering[0]?.attachments?.[0]?.name).toBe("c.png");

		const confirmed = q.confirmQueued("steer", "sad", { clientId: "cli-123", images: imageA }, token);
		expect(confirmed.id).toBe(view.entries.steering[0]!.id);
		expect(q.entries("steer")).toHaveLength(1);
	});
});

describe("kernel/conversation · 注册表", () => {
	it("同一 id 不能注册两次", () => {
		const reg = new ConversationRegistry();
		reg.add(makeConv("c1"));
		expect(() => reg.add(makeConv("c1"))).toThrow(/already registered/);
		expect(reg.size()).toBe(1);
	});

	it("会话文件索引唯一：重绑会摘掉旧映射，并返回被顶掉的对话（#1040）", () => {
		const reg = new ConversationRegistry();
		reg.add(makeConv("c1", { sessionFile: "/s/a.jsonl" }));
		reg.add(makeConv("c2"));
		expect(reg.bySessionFile("/s/a.jsonl")?.meta.id).toBe("c1");
		expect(reg.bindSessionFile("c2", "/s/a.jsonl")).toBe("c1");
		expect(reg.bySessionFile("/s/a.jsonl")?.meta.id).toBe("c2");
		expect(reg.get("c1")?.meta.sessionFile).toBeUndefined();
		expect(reg.bindSessionFile("c2", "/s/a.jsonl"), "没顶掉谁就不返回").toBeUndefined();
		reg.unbindSessionFile("c2");
		expect(reg.bySessionFile("/s/a.jsonl")).toBeUndefined();
	});

	it("同一份转录不许两个活着的持有者：add 直接 fail-closed，不动旧对话（#1040）", () => {
		const reg = new ConversationRegistry<Conversation>();
		reg.add(makeConv("c1", { sessionFile: "/s/a.jsonl" }));
		expect(() => reg.add(makeConv("c2", { sessionFile: "/s/a.jsonl" }))).toThrow(/already held by conversation c1/);
		expect(reg.size()).toBe(1);
		expect(reg.get("c1")?.meta.sessionFile).toBe("/s/a.jsonl");
	});

	it("退役的旧对话不挡新持有者（重绑回滚残留可以接手）", () => {
		const reg = new ConversationRegistry<Conversation>();
		const retired = makeConv("c1", { sessionFile: "/s/a.jsonl" });
		retired.retire();
		retired.finishRetire();
		reg.add(retired);
		reg.add(makeConv("c2", { sessionFile: "/s/a.jsonl" }));
		expect(reg.bySessionFile("/s/a.jsonl")?.meta.id).toBe("c2");
	});

	it("活动对话随移除被清空，不能激活不存在的对话", () => {
		const reg = new ConversationRegistry();
		reg.add(makeConv("c1"));
		reg.activate("c1");
		expect(reg.activeId()).toBe("c1");
		expect(reg.activeConv()?.meta.id).toBe("c1");
		reg.remove("c1");
		expect(reg.activeId()).toBe("");
		expect(reg.activeConv()).toBeUndefined();
		expect(() => reg.activate("c1")).toThrow(/not registered/);
	});

	it("seq 单调递增，list 返回快照", () => {
		const reg = new ConversationRegistry();
		expect(reg.nextSeq()).toBe(1);
		expect(reg.nextSeq()).toBe(2);
		reg.add(makeConv("c1"));
		const list = reg.list();
		reg.add(makeConv("c2"));
		expect(list).toHaveLength(1);
		expect(reg.list()).toHaveLength(2);
	});
});
