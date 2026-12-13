import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPendingCheckpointStore } from "../../server/pending-checkpoint-store.js";
import type { ManualCompactionRequest } from "../../server/core/runtime/app/manual-compaction.js";

/**
 * 「已登记、还没压」的 sidecar：只在「工具返回 → 压缩开始」那几毫秒里有用。
 * 这里守三件事：读一次就消费、过期/不合格的丢弃、清掉之后不会再复活。
 */
let dir: string;
let file: string;
let sidecar: string;

const request = (over: Partial<ManualCompactionRequest> = {}): ManualCompactionRequest => ({
	instructions: "keep these",
	focus: "f",
	// 正文门禁与工具入口同一份（≥300 字符 + ≥2 个 `## ` 分节），所以这里写一份真的合格正文。
	summary: [
		"## Goal",
		"把模型主动压缩改成「调完就压、压完自动续接」，并把「登记了但没压」的窗口用 sidecar 盖住，因为进程恰好在工具返回与压缩开始之间被杀时，内存里的 pending 会静默消失。",
		"## Constraints",
		"- 压缩执行仍然只有一处（`runManualCompaction`），sidecar 只负责「还欠一次压缩」这个事实。",
		"- 读回时**不关门**：没人说话的对话关门只会把投递全部 park 住。",
		"## Next Steps",
		"1. 打开会话时把 checkpoint 读回来当 pending，下一次收口补做。",
		"2. 补单测：落盘/读回只消费一次、过期丢弃、正文不合格不补做、清掉不复活。",
		"3. 跑 typecheck 与相关 vitest，确认没有把「同一份正文压两遍」的路径引入。",
	].join("\n"),
	keepRecentTokens: 4000,
	resume: true,
	...over,
});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pending-checkpoint-"));
	file = join(dir, "session.jsonl");
	sidecar = `${file}.pending-compaction.json`;
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("pending compaction sidecar", () => {
	it("落盘 → 读回 → 只消费一次，且不残留文件", async () => {
		const store = createPendingCheckpointStore(() => 1_000);
		await store.save(file, request());
		const raw = JSON.parse(readFileSync(sidecar, "utf8"));
		expect(raw).toMatchObject({ version: 1, requestedAt: 1_000, focus: "f", keepRecentTokens: 4000, resume: true });

		const taken = createPendingCheckpointStore(() => 2_000).take(file);
		expect(taken).toMatchObject({ focus: "f", keepRecentTokens: 4000, resume: true });
		expect(taken).not.toHaveProperty("version");
		expect(taken).not.toHaveProperty("requestedAt");
		expect(existsSync(sidecar)).toBe(false);
		expect(createPendingCheckpointStore().take(file)).toBeUndefined();
	});

	it("过期（>24h）直接丢弃：它只对「接得上刚才那一轮」有价值", async () => {
		const store = createPendingCheckpointStore(() => 0);
		await store.save(file, request());
		const day = 24 * 60 * 60 * 1000;
		expect(createPendingCheckpointStore(() => day + 1).take(file)).toBeUndefined();
		expect(existsSync(sidecar)).toBe(false);
	});

	it("正文不合格（与工具入口同一份门禁）不补做", async () => {
		const store = createPendingCheckpointStore(() => 0);
		await store.save(file, request({ summary: "## Goal\n太短" }));
		expect(store.take(file)).toBeUndefined();
	});

	it("坏文件与缺文件都不抛", async () => {
		const store = createPendingCheckpointStore();
		expect(store.take(file)).toBeUndefined();
		await store.save(file, request());
		rmSync(sidecar, { force: true });
		expect(store.take(file)).toBeUndefined();
	});

	it("clear 之后不会复活", async () => {
		const store = createPendingCheckpointStore();
		await store.save(file, request());
		store.clear(file);
		expect(store.take(file)).toBeUndefined();
		expect(existsSync(sidecar)).toBe(false);
	});

	it("没有 sessionFile 时不落盘（内存里排队仍然有效）", async () => {
		const store = createPendingCheckpointStore();
		await store.save("", request());
		await store.save("", request());
		expect(store.take("")).toBeUndefined();
		expect(existsSync(join(dir, ".pending-compaction.json"))).toBe(false);
	});
});
