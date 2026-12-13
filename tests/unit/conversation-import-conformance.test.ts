/**
 * 对话导入的**跨源一致性**守卫（6 个来源跑同一套断言）。
 *
 * 为什么需要：每个来源都有自己的单测，但"新增一个引擎时把契约写歪"这类问题只在**共性**上暴露——
 * `engine` 字段写错、`externalId` 为空、`cwd` 缺失、时间戳不是数字、`list()` 在没装该引擎的机器上抛异常。
 * 这里不碰网络也不依赖某台机器装了谁：只断言**形状与容错**，真实解析仍由各源自己的测试覆盖。
 */
import { existsSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IMPORT_ENGINES, importEngineInfos, type ImportSource } from "../../server/conversation-import/index.js";
import { agyImportSource } from "../../server/conversation-import/engines/agy.js";
import { claudeImportSource } from "../../server/conversation-import/engines/claude.js";
import { codexImportSource } from "../../server/conversation-import/engines/codex.js";
import { dshImportSource } from "../../server/conversation-import/engines/dsh.js";
import { opencodeImportSource } from "../../server/conversation-import/engines/opencode.js";
import { piImportSource } from "../../server/conversation-import/engines/pi.js";

const SOURCES: readonly ImportSource[] = [
	claudeImportSource,
	codexImportSource,
	agyImportSource,
	opencodeImportSource,
	dshImportSource,
	piImportSource,
];

describe("conversation import conformance", () => {
	it("registers exactly one source per import engine (no orphans either way)", () => {
		expect(SOURCES.map((source) => source.engine).sort()).toEqual([...IMPORT_ENGINES].sort());
		expect(new Set(SOURCES.map((source) => source.engine)).size).toBe(SOURCES.length);
	});

	it("reports availability without throwing, and scans without breaking on a machine that has nothing", async () => {
		const infos = importEngineInfos();
		expect(infos.map((info) => info.engine).sort()).toEqual([...IMPORT_ENGINES].sort());
		for (const info of infos) expect(typeof info.available).toBe("boolean");

		for (const source of SOURCES) {
			// 没装 / 没用过该引擎 → 空列表（不是异常）；装了 → 形状必须合规。
			const candidates = await source.list(5).catch((error: unknown) => {
				throw new Error(`${source.engine}.list() threw: ${String(error)}`);
			});
			expect(Array.isArray(candidates)).toBe(true);
			for (const candidate of candidates) {
				expect(candidate.engine).toBe(source.engine);
				expect(candidate.externalId.trim().length, `${source.engine}: externalId`).toBeGreaterThan(0);
				expect(candidate.cwd.trim().length, `${source.engine}: cwd`).toBeGreaterThan(0);
				expect(candidate.title.trim().length, `${source.engine}: title`).toBeGreaterThan(0);
				expect(typeof candidate.preview).toBe("string");
				expect(Number.isFinite(candidate.createdAt), `${source.engine}: createdAt`).toBe(true);
				expect(Number.isFinite(candidate.updatedAt), `${source.engine}: updatedAt`).toBe(true);
				expect(candidate.updatedAt).toBeGreaterThanOrEqual(candidate.createdAt);
				expect(candidate.sourcePath.trim().length, `${source.engine}: sourcePath`).toBeGreaterThan(0);
			}
		}
	});

	it("only points at files that exist when it returns candidates (scan must not invent sessions)", async () => {
		for (const source of SOURCES) {
			const candidates = await source.list(5);
			for (const candidate of candidates) {
				expect(existsSync(candidate.sourcePath), `${source.engine}: ${candidate.sourcePath}`).toBe(true);
				// SQLite 来源可能只给库内 id 而不给独立文件；给了路径就必须是文件。
				const stat = statSync(candidate.sourcePath);
				expect(stat.isFile() || stat.isDirectory()).toBe(true);
			}
		}
	});

	it("dedupes by externalId inside a single scan (two rows for one session = double import later)", async () => {
		for (const source of SOURCES) {
			const candidates = await source.list(20);
			const ids = candidates.map((candidate) => candidate.externalId);
			expect(new Set(ids).size, `${source.engine}: duplicate externalId`).toBe(ids.length);
		}
	});
});
