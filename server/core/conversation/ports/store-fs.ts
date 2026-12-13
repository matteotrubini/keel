/** 文件系统存储：一条会话一个 JSON 文件。写入走 `rename`，读者永远看不到半份。 */
import type { ConversationStore, FilePort } from "../ports.js";
import type { ConversationRecord, ConversationSummary } from "../types.js";
import { SCHEMA_VERSION } from "../types.js";

function summarize(record: ConversationRecord): ConversationSummary {
	return {
		id: record.id,
		title: record.title,
		scope: record.scope,
		cwd: record.cwd,
		engine: record.provenance.engine,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		...(record.pinned ? { pinned: true } : {}),
		messages: record.messages.length,
	};
}

/** 会话 id 直接当文件名：只允许保守字符集，其余一律拒绝（不做静默替换，免得写进去读不出来）。 */
function fileNameFor(id: string): string {
	if (!/^[a-zA-Z0-9._-]+$/.test(id) || id === "." || id === "..") {
		throw new Error(`invalid conversation id: ${JSON.stringify(id)}`);
	}
	return `${id}.json`;
}

function parseRecord(text: string): ConversationRecord | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object") return undefined;
		const record = parsed as ConversationRecord;
		if (record.schemaVersion !== SCHEMA_VERSION) return undefined;
		if (typeof record.id !== "string" || !Array.isArray(record.messages)) return undefined;
		return record;
	} catch {
		// 坏文件跳过：一个文件坏了不该让整个列表消失。
		return undefined;
	}
}

export function createFsStore(options: { root: string; files: FilePort }): ConversationStore {
	const dirOf = (scope: string): string => `${options.root}/${scope.replace(/[^a-zA-Z0-9._-]/g, "_")}`;

	return {
		async load(id) {
			const path = await findPath(id);
			if (!path) return null;
			const chunks: string[] = [];
			for await (const line of options.files.readLines(path)) chunks.push(line);
			return parseRecord(chunks.join("\n")) ?? null;
		},

		async save(record) {
			if (record.schemaVersion !== SCHEMA_VERSION) {
				throw new Error(`unsupported schema version: ${String(record.schemaVersion)}`);
			}
			const dir = dirOf(record.scope);
			await options.files.mkdirp(dir);
			await options.files.writeFile(`${dir}/${fileNameFor(record.id)}`, JSON.stringify(record));
		},

		async list(query = {}) {
			const scopes = query.scope
				? [query.scope]
				: (await options.files.listDir(options.root)).filter((entry) => entry.isDir).map((entry) => entry.name);
			const out: ConversationSummary[] = [];
			for (const scope of scopes) {
				const dir = dirOf(scope);
				for (const entry of await options.files.listDir(dir)) {
					if (entry.isDir || !entry.name.endsWith(".json")) continue;
					const chunks: string[] = [];
					for await (const line of options.files.readLines(`${dir}/${entry.name}`)) chunks.push(line);
					const record = parseRecord(chunks.join("\n"));
					if (record) out.push(summarize(record));
				}
			}
			out.sort((a, b) => b.updatedAt - a.updatedAt);
			return typeof query.limit === "number" ? out.slice(0, Math.max(0, query.limit)) : out;
		},

		async delete(id) {
			const path = await findPath(id);
			if (path) await options.files.rm(path);
		},
	};

	/** 跨 scope 按 id 找：调用方只知道 id，不知道它归在哪个 scope 目录。 */
	async function findPath(id: string): Promise<string | undefined> {
		const fileName = fileNameFor(id);
		for (const entry of await options.files.listDir(options.root)) {
			if (!entry.isDir) continue;
			const candidate = `${options.root}/${entry.name}/${fileName}`;
			if (await options.files.stat(candidate)) return candidate;
		}
		return undefined;
	}
}
