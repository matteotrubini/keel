/** 内存存储：测试与「无盘宿主」用。进程退出即消失，语义与 fs 实现一致。 */
import type { ConversationStore } from "../ports.js";
import type { ConversationRecord, ConversationSummary } from "../types.js";
import { SCHEMA_VERSION } from "../types.js";

/** 结构化克隆：读写两侧不共享引用，否则调用方改一下就把「真值」改了，测试会假绿。 */
function clone<T>(value: T): T {
	return structuredClone(value);
}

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

export interface MemoryStore extends ConversationStore {
	/** 测试用：直接看内存里现在有几条。 */
	size(): number;
}

export function createMemoryStore(seed: readonly ConversationRecord[] = []): MemoryStore {
	const rows = new Map<string, ConversationRecord>();
	for (const record of seed) rows.set(record.id, clone(record));

	return {
		async load(id) {
			const found = rows.get(id);
			return found ? clone(found) : null;
		},
		async save(record) {
			if (record.schemaVersion !== SCHEMA_VERSION) {
				throw new Error(`unsupported schema version: ${String(record.schemaVersion)}`);
			}
			rows.set(record.id, clone(record));
		},
		async list(query = {}) {
			const all = [...rows.values()];
			const filtered = query.scope ? all.filter((record) => record.scope === query.scope) : all;
			const sorted = filtered.sort((a, b) => b.updatedAt - a.updatedAt);
			const limited = typeof query.limit === "number" ? sorted.slice(0, Math.max(0, query.limit)) : sorted;
			return limited.map(summarize);
		},
		async delete(id) {
			rows.delete(id);
		},
		size() {
			return rows.size;
		},
	};
}
