import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StorageBlockedError, resetStorageIntegrityForTests } from "../../server/core/runtime/versioned-doc.js";
import { modelUsageDocPath, modelUsageStore, normalizeModelUsageCounts } from "../../server/model-usage-store.js";

const dirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "keel-model-usage-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	resetStorageIntegrityForTests();
	while (dirs.length > 0) {
		const dir = dirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("modelUsageStore", () => {
	it("空目录读取返回空对象且不报错", () => {
		const dir = makeTempDir();
		expect(modelUsageStore(dir).getUsage()).toEqual({});
	});

	it("increment 持久化到 dataDir/model-usage.json 且并发不丢次数", async () => {
		const dir = makeTempDir();
		const store = modelUsageStore(dir);
		await Promise.all([
			store.increment("openai/gpt-5"),
			store.increment("openai/gpt-5"),
			store.increment("anthropic/claude-4"),
			store.increment("openai/gpt-5"),
		]);
		expect(modelUsageStore(dir).getUsage()).toEqual({
			"openai/gpt-5": 3,
			"anthropic/claude-4": 1,
		});
	});

	it("merge 取较大值合并，不重复翻倍", async () => {
		const dir = makeTempDir();
		const store = modelUsageStore(dir);
		await store.increment("a/1");
		await store.increment("a/1");
		const merged = await store.merge({ "a/1": 5, "b/2": 3 });
		expect(merged).toEqual({ "a/1": 5, "b/2": 3 });
		// 再次用更小值 merge 不会覆盖已有的更高值
		const merged2 = await store.merge({ "a/1": 2, "b/2": 1 });
		expect(merged2).toEqual({ "a/1": 5, "b/2": 3 });
	});

	it("遇到不认识的未来版本时拒写并保留原文件", async () => {
		const dir = makeTempDir();
		writeFileSync(modelUsageDocPath(dir), JSON.stringify({ version: 99, counts: { "x/y": 10 } }), "utf8");
		await expect(modelUsageStore(dir).increment("x/y")).rejects.toThrow(StorageBlockedError);
	});

	it("normalizeModelUsageCounts 过滤非法 key 与非正整数", () => {
		expect(
			normalizeModelUsageCounts({
				"ok/1": 2.9,
				"": 3,
				"bad\u0000id": 5,
				"neg/1": -1,
				"zero/1": 0,
			}),
		).toEqual({ "ok/1": 2 });
	});
});
