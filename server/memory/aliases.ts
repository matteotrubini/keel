import { join } from "node:path";
import { openVersionedDoc } from "../core/runtime/versioned-doc.js";
import { memoryBaseDir, normalizeMemoryDocPath, normalizeMemoryFolderPath } from "./paths.js";

/**
 * 记忆的**显示别名**（人侧）：只改面板里「它叫什么」，永远不参与定位。
 *
 * 为什么需要它：`bot/<botId>` 这类 scope 的身份是 uuid，面板直接把路径段当标签渲染，
 * 于是一串 `d785cb08-…` 摆在树上谁也认不出是哪个 Bot；文章与文件夹也没有地方写"人话名字"。
 *
 * 三条设计约束（不靠约定，靠结构）：
 *   1. **定位仍只认路径**：别名单独存一张表，读/写/检索/同步没有一处会读它。删掉整个文件，
 *      记忆一字不丢，只是标签回到原名。
 *   2. **不落在文章正文里**：Bot 记忆的 `MEMORY.md` / `facts/*.md` 是 `index.jsonl` 的**投影**，
 *      每次 `promote/forget` 都整篇重写 —— 别名若写在 frontmatter 里会被下一次投影洗掉。
 *      文件夹更是根本没有文件可写。所以两者共用这一张表。
 *   3. **不落在索引缓存里**：`.index`（SQLite）是可随时重建的派生缓存，别名写进去等于丢数据。
 *      因此走 `versioned-doc`：认不出版本就原地保留、拒写，而不是当成空表写回去。
 *
 * 文件在 `<dataDir>/memory/.aliases.json`（点开头：`list` 与 `treeAll` 都跳过点文件，
 * 不会被误当成记忆文档），随记忆目录一起搬走/备份。
 */

export const MEMORY_ALIAS_MAX_CHARS = 64;

export type MemoryAliasKind = "doc" | "folder";

export interface MemoryAliasDoc {
	version: 1;
	updatedAt: number;
	/** 键 = 相对 `<dataDir>/memory` 的路径（文章带 `.md`，文件夹不带）；值 = 显示名。 */
	aliases: Record<string, string>;
}

export interface MemoryAliasSetInput {
	kind: MemoryAliasKind;
	/** 相对 `<dataDir>/memory` 的路径。 */
	path: string;
	/** 空串 = 清除该别名（回落到原名/Bot 名）。 */
	alias: string;
}

export type MemoryAliasMap = Record<string, string>;

export function memoryAliasesPath(dataDir: string): string {
	return join(memoryBaseDir(dataDir), ".aliases.json");
}

const emptyDoc = (): MemoryAliasDoc => ({ version: 1, updatedAt: 0, aliases: {} });

function openAliasDoc(dataDir: string) {
	return openVersionedDoc<MemoryAliasDoc>({
		file: memoryAliasesPath(dataDir),
		label: "记忆显示别名",
		versions: [1],
		empty: emptyDoc,
		parse: (obj) => {
			if (obj.version !== 1 || !obj.aliases || typeof obj.aliases !== "object" || Array.isArray(obj.aliases)) {
				return null;
			}
			const aliases: MemoryAliasMap = {};
			for (const [key, value] of Object.entries(obj.aliases as Record<string, unknown>)) {
				// 单条坏数据不该拖垮整张表：认不出的键/值直接跳过（读侧宽容，写侧照旧只写认得的）。
				if (typeof key !== "string" || typeof value !== "string") continue;
				const clean = value.trim();
				if (!clean) continue;
				aliases[key] = clean.slice(0, MEMORY_ALIAS_MAX_CHARS);
			}
			return { version: 1, updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0, aliases };
		},
		serialize: (doc) => ({ version: 1, updatedAt: doc.updatedAt, aliases: { ...doc.aliases } }),
	});
}

/** 同一张表的所有读-改-写串行执行（面板连续改名不该互相覆盖）。 */
const writeChains = new Map<string, Promise<unknown>>();

function enqueueAliasWrite<T>(file: string, operation: () => Promise<T>): Promise<T> {
	const previous = writeChains.get(file) ?? Promise.resolve();
	const run = previous.then(operation, operation);
	const tail = run.then(
		() => {},
		() => {},
	);
	writeChains.set(file, tail);
	void tail.then(() => {
		if (writeChains.get(file) === tail) writeChains.delete(file);
	});
	return run;
}

/** 读整张别名表。文件不存在 / 认不出版本都返回空表（只影响显示）。 */
export function readMemoryAliases(dataDir: string): MemoryAliasMap {
	return { ...openAliasDoc(dataDir).read().aliases };
}

/**
 * 写一条别名（`alias` 空串 = 删除该条）。返回写后的整张表。
 * `foreign` / `damaged` 时由 `versioned-doc` 抛 `StorageBlockedError`，绝不把空表写回去。
 */
export async function setMemoryAlias(dataDir: string, input: MemoryAliasSetInput): Promise<MemoryAliasMap> {
	const path = input.kind === "folder" ? normalizeMemoryFolderPath(input.path) : normalizeMemoryDocPath(input.path);
	const alias = String(input.alias ?? "")
		// 别名是给人看的单行标签：换行/控制字符会让行高与 title 全都乱掉。
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.trim()
		.slice(0, MEMORY_ALIAS_MAX_CHARS);
	const doc = openAliasDoc(dataDir);
	return enqueueAliasWrite(doc.file, async () => {
		const current = doc.assertWritable();
		const aliases: MemoryAliasMap = { ...current.aliases };
		if (alias) aliases[path] = alias;
		else delete aliases[path];
		// `writeJsonAtomic` 自带 mkdir：第一次写时 `<dataDir>/memory` 可能还不存在。
		await doc.write({ version: 1, updatedAt: Date.now(), aliases });
		return aliases;
	});
}
