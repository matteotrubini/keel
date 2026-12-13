/**
 * 出帧闸「决策表」单源守卫。
 *
 * 两个引擎曾经各自实现过一份「跳 / 增量 / 全量」判定（扇出用的 `server/snapshot-channel.ts`
 * 与 pi 引擎的 `domains/snapshots/publisher.ts`）——前者按 sink 记基线、后者只能按**客户端**记
 * （引擎不知道这个客户端开了几个 tab），于是同一条不变式在两个引擎里结论不同：
 * 通用引擎发增量，pi 引擎永远发全量。现在**判定只有一处**：
 * - 决策表：`domains/snapshots/snapshot-plan.ts` 的 `planSnapshot`（唯一）；
 * - 闸：`domains/snapshots/channel.ts` 的 `SnapshotChannel`（**每 sink 一份**基线，唯一）；
 * - 生产者（`publisher.ts` / `universal-session`）只产内容 + `rev` + 节流/合并。
 *
 * 本守卫用**同一张场景表**同时驱动 `planSnapshot` 与真实的 `SnapshotChannel`，证明两者判定一致。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planSnapshot } from "../../server/core/runtime/domains/snapshots/snapshot-plan.js";
import { SnapshotChannel, snapshotContentKey, type SnapshotProduct } from "../../server/snapshot-channel.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function source(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

const CONV = "c1";

function product(
	over: Partial<SnapshotProduct> & { ids?: readonly string[]; extra?: Record<string, unknown> } = {},
): SnapshotProduct {
	const ids = over.ids ?? ["m1"];
	const light = { sessionId: CONV, isStreaming: false, ...(over.extra ?? {}) } as SnapshotProduct["light"];
	const p: SnapshotProduct = {
		conversationId: over.conversationId ?? CONV,
		rev: over.rev ?? 1,
		contentKey: over.contentKey ?? snapshotContentKey(light),
		light,
		messages: ids.map((id) => ({ id, role: "user", content: [], timestamp: 0 })) as SnapshotProduct["messages"],
		ids,
	};
	return { ...p, ...over, light };
}

type Row = {
	name: string;
	primed?: SnapshotProduct;
	push: SnapshotProduct;
	options?: { force?: boolean; since?: number };
	dropped?: boolean;
	expected: "skipped" | "delta" | "full" | "dropped";
};

const ROWS: Row[] = [
	{ name: "新 sink 第一帧：全量", push: product(), expected: "full" },
	{
		name: "同内容重复帧：不发",
		primed: product({ rev: 1 }),
		push: product({ rev: 2 }),
		expected: "skipped",
	},
	{
		name: "纯追加：增量",
		primed: product({ rev: 1, ids: ["m1"] }),
		push: product({ rev: 2, ids: ["m1", "m2"] }),
		expected: "delta",
	},
	{
		name: "非追加（消息被替换）：全量",
		primed: product({ rev: 1, ids: ["m1"] }),
		push: product({ rev: 2, ids: ["m9"], extra: { isStreaming: true } }),
		expected: "full",
	},
	{
		name: "换会话：全量",
		primed: product({ rev: 1 }),
		push: product({ rev: 2, conversationId: "c2" }),
		expected: "full",
	},
	{
		name: "force：内容没变也发全量",
		primed: product({ rev: 1 }),
		push: product({ rev: 2 }),
		options: { force: true },
		expected: "full",
	},
	{
		name: "since 命中且纯追加：增量",
		primed: product({ rev: 5, ids: ["m1"] }),
		push: product({ rev: 6, ids: ["m1", "m2"] }),
		options: { since: 5 },
		expected: "delta",
	},
	{
		name: "since 对不上：全量（不信任客户端）",
		primed: product({ rev: 5, ids: ["m1"] }),
		push: product({ rev: 6, ids: ["m1", "m2"] }),
		options: { since: 3 },
		expected: "full",
	},
	{
		name: "交付被丢弃：dropped（基线不提交）",
		primed: product({ rev: 1 }),
		push: product({ rev: 2, ids: ["m1", "m2"] }),
		dropped: true,
		expected: "dropped",
	},
];

describe("出帧闸：决策表单源", () => {
	it("闸只调同一份 planSnapshot，生产者不再自己判", () => {
		expect(source("server/core/runtime/domains/snapshots/channel.ts")).toContain("planSnapshot(");
		// 生产者只产内容：一旦它又自己调决策表，就是两份判定的起点。
		for (const producer of [
			"server/core/runtime/domains/snapshots/publisher.ts",
			"server/universal/universal-session.ts",
		]) {
			expect(source(producer), `${producer} 不该自己判全量/增量`).not.toContain("planSnapshot(");
		}
		// 扇出闸不该再有自己的一套「要不要全量」的判定变量。
		expect(source("server/core/runtime/domains/snapshots/channel.ts")).not.toContain("wantsFull");
	});

	it("两个引擎的生产者都把内容交给闸（不是一个在窗内一个在窗外）", () => {
		expect(source("server/universal/universal-session.ts")).toContain("new SnapshotSinkSet(");
		// pi 引擎的闸在宿主叶子（基线跟运行时走）：生产者只经 `publishSnapshot` 交内容。
		expect(source("server/core/runtime/app/snapshot-host.ts")).toContain("new SnapshotSinkSet(");
		expect(source("server/core/runtime/domains/snapshots/publisher.ts")).toContain("publishSnapshot");
	});

	for (const row of ROWS) {
		it(`场景一致：${row.name}`, () => {
			const channel = new SnapshotChannel();
			if (row.primed) channel.push(row.primed, () => true, { force: true });
			let delivered: unknown = null;
			const kind = channel.push(
				row.push,
				(message) => {
					delivered = message;
					return row.dropped ? false : true;
				},
				row.options ?? {},
			);
			expect(kind).toBe(row.expected);

			// 决策表对同一场景给出的种类必须与闸一致（dropped 只是「交付被丢」，决策本身仍是增量）。
			const prev = row.primed ?? null;
			const sameConversation = Boolean(prev && prev.conversationId === row.push.conversationId);
			const unchanged = Boolean(
				prev && sameConversation && prev.contentKey === row.push.contentKey && prev.ids.join() === row.push.ids.join(),
			);
			const sinceUsable = Boolean(
				prev &&
				sameConversation &&
				(row.options?.since === undefined || row.options.since === prev.rev) &&
				prev.ids.length <= row.push.ids.length &&
				prev.ids.every((id, i) => row.push.ids[i] === id),
			);
			const plan = planSnapshot({
				lastRev: prev?.rev ?? 0,
				rev: row.push.rev,
				changed: !unchanged,
				sameConversation,
				forceFull: row.options?.force === true || !sinceUsable,
			});
			const planned = plan.kind === "skip" ? "skipped" : plan.kind;
			expect(planned).toBe(row.expected === "dropped" ? "delta" : row.expected);
			if (row.expected === "full") expect((delivered as { type?: string })?.type).toBe("snapshot");
			if (row.expected === "delta") expect((delivered as { type?: string })?.type).toBe("snapshot_delta");
			if (row.expected === "dropped") {
				// 交付被丢弃 = 基线停在上一帧：下一帧的增量要按**已提交的基线**切（不是从丢掉的帧切）。
				let next: unknown = null;
				expect(
					channel.push(product({ rev: row.push.rev + 1, ids: row.push.ids }), (message) => {
						next = message;
						return true;
					}),
				).toBe("delta");
				const delta = next as { baseRev?: number; appended?: Array<{ id: string }> };
				expect(delta.baseRev).toBe(row.primed?.rev);
				expect(delta.appended?.map((m) => m.id)).toEqual(["m2"]);
			}
		});
	}
});
