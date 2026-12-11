/**
 * agy 目录（`agy-catalog.ts`）的守卫：模型族合并与引擎级识图标记。
 *
 * 原来的 print 传输（`--output-format stream-json`）已删除，它的用例随之删除；
 * 属于目录的这两组断言（识图标记 / 缓存回放）搬到这里，钉的是 `listModels()`。
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyCatalog } from "../../server/universal/drivers/agy-catalog.js";
import { CliModelDiscoveryStore } from "../../server/universal/cli-model-discovery.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

function createFakeAgyExecutable(dir: string, scriptBody: string): string {
	const file = join(dir, "fake-agy.mjs");
	writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
	return file;
}

describe("agy 模型的视觉能力标记（#1114）：目录层", () => {
	const modelsScript = `
console.log("gemini-4-neon\\t\\tGemini 4 Neon");
console.log("claude-4-sonnet\\t\\tClaude 4 Sonnet");
process.exit(0);
`;

	it("`agy models` 的目录没有 vision 字段时按引擎能力补 image（ACP 已声明 promptCapabilities.image）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-vision-"));
		try {
			const script = createFakeAgyExecutable(dir, modelsScript);
			const driver = new AgyCatalog(dir, { executablePath: script, dataDir: dir });
			const models = await driver.listModels(true);
			expect(models.length).toBeGreaterThan(1);
			for (const m of models) {
				expect(m.input, m.id).toContain("image");
				expect(m.vision, m.id).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("落盘缓存的条目也带标记（下次探测失败回放时不会退回「不支持识图」）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-vision-cache-"));
		try {
			const script = createFakeAgyExecutable(dir, modelsScript);
			await new AgyCatalog(dir, { executablePath: script, dataDir: dir }).listModels(true);
			// 同一个 dataDir、CLI 不可用：只能走缓存回放。
			const replay = await new AgyCatalog(dir, { executablePath: join(dir, "missing-agy"), dataDir: dir }).listModels(
				true,
			);
			expect(replay.length).toBeGreaterThan(1);
			for (const m of replay) {
				expect(m.input, m.id).toContain("image");
				expect(m.vision, m.id).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("显式声明过 input 的条目（models.json override）不被强行加回 image", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-vision-override-"));
		try {
			const script = createFakeAgyExecutable(dir, modelsScript);
			const store = new CliModelDiscoveryStore(dir);
			store.setOverride("agy", "gemini-4-neon", { input: ["text"] });
			const models = await new AgyCatalog(dir, { executablePath: script, dataDir: dir }).listModels(true);
			const overridden = models.find((m) => m.id === "gemini-4-neon")!;
			expect(overridden.input).toEqual(["text"]);
			expect(overridden.vision).toBe(false);
			// 没表态的条目照旧按引擎能力补。
			expect(models.find((m) => m.id === "claude-4-sonnet")?.vision).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("引擎级假设不写进 discovery 缓存（缓存只存「发现到的事实」）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-vision-cache-pure-"));
		try {
			const script = createFakeAgyExecutable(dir, modelsScript);
			await new AgyCatalog(dir, { executablePath: script, dataDir: dir }).listModels(true);
			const cached = new CliModelDiscoveryStore(dir).getState("agy").models;
			expect(cached.length).toBeGreaterThan(0);
			for (const m of cached) expect(m.vision, m.id).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("内置兜底（无 CLI、无缓存）同样带标记", async () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-vision-builtin-"));
		try {
			const driver = new AgyCatalog(dir, { executablePath: join(dir, "missing-agy") });
			const models = await driver.listModels(true);
			expect(models).toHaveLength(1);
			expect(models[0]!.input).toContain("image");
			expect(models[0]!.vision).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});
});
