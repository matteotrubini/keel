import { describe, expect, it } from "vitest";
import {
	clearManualCompaction,
	estimateContextStats,
	hasManualCompaction,
	peekManualCompaction,
	requestManualCompaction,
	restoreManualCompaction,
	takePendingCheckpoint,
	type PendingCheckpointStorePort,
} from "../../server/core/runtime/app/manual-compaction.js";

/**
 * 模型主动压缩的排队语义（`compact_context`）：
 * - 工具在回合中间只能**登记**（真压会 abort 当前轮）；
 * - 登记立刻关压缩门（`markQueuedCompaction`），门外不许再挤投递进来；
 * - 正文单源：`summary` 由压缩补丁在压缩时**取走**（`takePendingCheckpoint`），
 *   取走即请求已执行——所以「自动阈值压缩抢先」与「收口后手动压缩」永远只压一次。
 * - checkpoint 同时落 sidecar（端口归宿主）：重启后读回来补做，但**不关门**（没回合可压）。
 */
const conv = () => {
	const gates: unknown[] = [];
	const state: { compaction: { phase: string } | null } = { compaction: null };
	return {
		gates,
		state,
		conv: {
			id: "c1",
			meta: { id: "c1", cwd: "/proj", clientId: "cli", title: "t", kind: "user", sessionFile: "/s/c1.jsonl" },
			get compaction() {
				return state.compaction;
			},
			setCompaction: (next: { phase: string } | null) => {
				gates.push(next);
				state.compaction = next;
				return true;
			},
		} as never,
	};
};

/** 假 sidecar：只记调用，不碰 fs（真正的落盘在 `pending-checkpoint-store.test.ts`）。 */
const store = () => {
	const saved: { file: string; request: unknown }[] = [];
	const cleared: string[] = [];
	const box = { next: undefined as unknown };
	const port: PendingCheckpointStorePort = {
		save: (file, request) => {
			saved.push({ file, request });
		},
		clear: (file) => {
			cleared.push(file);
		},
		take: () => box.next as never,
	};
	return { port, saved, cleared, box };
};

describe("manual-compaction", () => {
	it("登记即关压缩门，读不消费、取走只成功一次", () => {
		const { conv: c, gates } = conv();
		expect(hasManualCompaction(c)).toBe(false);
		requestManualCompaction(c, { instructions: "keep this", focus: "f", summary: "## Goal\ns" });
		expect(hasManualCompaction(c)).toBe(true);
		expect(gates).toHaveLength(1);
		// 收口路径只读不取：正文要留给压缩补丁在压缩时消费，否则手动压缩会退化成再发一次摘要请求。
		expect(peekManualCompaction(c)).toMatchObject({ instructions: "keep this", focus: "f" });
		expect(peekManualCompaction(c)).toMatchObject({ instructions: "keep this" });
		expect(takePendingCheckpoint(c)).toBe("## Goal\ns");
		expect(takePendingCheckpoint(c)).toBeUndefined();
		expect(hasManualCompaction(c)).toBe(false);
	});

	it("没有正文时不消费请求：留给收口路径按普通压缩跑", () => {
		const { conv: c } = conv();
		requestManualCompaction(c, { instructions: "i", focus: "f" });
		expect(takePendingCheckpoint(c)).toBeUndefined();
		expect(hasManualCompaction(c)).toBe(true);
		clearManualCompaction(c);
	});

	it("收尾清掉没被消费的请求（压缩失败 / 无可压缩内容）", () => {
		const { conv: c } = conv();
		requestManualCompaction(c, { instructions: "i", focus: "f", summary: "## Goal\ns" });
		expect(clearManualCompaction(c)).toBe(true);
		expect(peekManualCompaction(c)).toBeUndefined();
		expect(clearManualCompaction(c)).toBe(false);
	});

	it("清请求时连带开门：`queued` 没有请求就不该存在（防止对话永久卡在压缩态）", () => {
		const { conv: c, state } = conv();
		requestManualCompaction(c, { instructions: "i", focus: "f", summary: "## Goal\ns" });
		expect(state.compaction?.phase).toBe("queued");
		clearManualCompaction(c);
		expect(state.compaction).toBeNull();
	});

	it("`running` 相不碰：真在压的时候开门会放进新回合", () => {
		const { conv: c, state } = conv();
		state.compaction = { phase: "running" };
		expect(clearManualCompaction(c)).toBe(false);
		expect(state.compaction?.phase).toBe("running");
	});

	it("体量估算是字符/4，且只算模型可见文字", () => {
		const stats = estimateContextStats([
			{ role: "user", content: "12345" },
			{ role: "assistant", content: [{ type: "text", text: "abcdefg" }, { type: "image" }] },
			{ role: "tool", content: [{ type: "text", text: "abc" }] },
		]);
		expect(stats.messageCount).toBe(3);
		expect(stats.estimatedTokens).toBe(Math.ceil((5 + 7 + 3) / 4));
	});

	it("思考块与工具调用参数计入体量估算", () => {
		const stats = estimateContextStats([
			{ role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(400) }] },
			{ role: "assistant", content: [{ type: "toolCall", arguments: { command: "y".repeat(400) } }] },
		]);
		expect(stats.estimatedTokens).toBe(Math.ceil((400 + JSON.stringify({ command: "y".repeat(400) }).length) / 4));
	});

	describe("sidecar（重启后补做）", () => {
		it("登记时落盘、取走正文时删盘、收尾时也删盘", () => {
			const s = store();
			const { conv: c } = conv();
			requestManualCompaction(c, { instructions: "i", focus: "f", summary: "## Goal\ns" }, s.port);
			expect(s.saved).toHaveLength(1);
			expect(s.saved[0]).toMatchObject({ file: "/s/c1.jsonl", request: { focus: "f" } });
			expect(takePendingCheckpoint(c, s.port)).toBe("## Goal\ns");
			expect(s.cleared).toEqual(["/s/c1.jsonl"]);

			const other = store();
			const { conv: c2 } = conv();
			requestManualCompaction(c2, { instructions: "i", focus: "f" }, other.port);
			clearManualCompaction(c2, other.port);
			expect(other.cleared).toEqual(["/s/c1.jsonl"]);
		});

		it("读回时**不关门**：没人说话的对话关门只会把投递全 park 住", () => {
			const s = store();
			s.box.next = { instructions: "i", focus: "f", summary: "## Goal\ns", resume: true };
			const { conv: c, gates } = conv();
			const restored = restoreManualCompaction(c, "/s/c1.jsonl", s.port);
			expect(restored).toMatchObject({ focus: "f", restored: true });
			expect(hasManualCompaction(c)).toBe(true);
			expect(gates).toHaveLength(0);
		});

		it("没有 checkpoint / 没有 sessionFile 时读回什么都不做", () => {
			const s = store();
			const { conv: c, gates } = conv();
			expect(restoreManualCompaction(c, "/s/c1.jsonl", s.port)).toBeUndefined();
			s.box.next = { instructions: "i", focus: "f", summary: "## Goal\ns" };
			expect(restoreManualCompaction(c, undefined, s.port)).toBeUndefined();
			expect(hasManualCompaction(c)).toBe(false);
			expect(gates).toHaveLength(0);
		});

		it("sidecar 读写失败不影响登记（下次重启少一层保险，不是错误）", () => {
			const { conv: c, state } = conv();
			const throwing: PendingCheckpointStorePort = {
				save: () => {
					throw new Error("disk full");
				},
				clear: () => {
					throw new Error("disk full");
				},
				take: () => {
					throw new Error("disk full");
				},
			};
			expect(() => requestManualCompaction(c, { instructions: "i", focus: "f" }, throwing)).not.toThrow();
			expect(state.compaction?.phase).toBe("queued");
			expect(clearManualCompaction(c, throwing)).toBe(true);
			expect(restoreManualCompaction(c, "/s/c1.jsonl", throwing)).toBeUndefined();
		});
	});
});
