import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { piSessionsRoot, readCwdFromSessionHeader } from "./session-search.js";
import { lastUserMessageAt } from "./core/runtime/domains/history/edited-at.js";
import type { EngineId, SessionSummary } from "./protocol.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";
import type { UniversalConversation } from "./universal/universal-types.js";

export interface UnifiedBootstrapOptions {
	dataDir: string;
	agentDir?: string;
}

const UNIVERSAL_ENGINES: readonly EngineId[] = ["claude", "codex", "agy", "opencode", "dsh", "pi-acp", "durable"];

async function scanUniversalDir(index: UnifiedSessionIndex, dataDir: string, engine: EngineId): Promise<void> {
	const base = join(dataDir, "universal-sessions", engine);
	let projDirs: string[];
	try {
		projDirs = await readdir(base);
	} catch {
		return;
	}
	const byCwd = new Map<string, SessionSummary[]>();
	for (const dirName of projDirs) {
		const dirPath = join(base, dirName);
		let files: string[];
		try {
			files = await readdir(dirPath);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			try {
				const raw = await readFile(join(dirPath, file), "utf-8");
				const conv = JSON.parse(raw) as Partial<UniversalConversation>;
				if (!conv || conv.engine !== engine || !conv.id || !Array.isArray(conv.messages) || !conv.cwd) continue;
				if (conv.isEphemeral) continue;
				if (conv.messages.length === 0 && !conv.pinned) continue;
				const firstUser = conv.messages.find((m) => m.role === "user");
				const textBlock = firstUser?.content?.find((b) => b.type === "text") as { text?: string } | undefined;
				const firstMsg = textBlock?.text ?? conv.title ?? "";
				const editedAt = lastUserMessageAt(conv.messages);
				const list = byCwd.get(conv.cwd) ?? [];
				list.push({
					path: conv.id,
					sessionId: conv.id,
					cwd: conv.cwd,
					name: conv.title,
					displayName: conv.title,
					firstMessage: firstMsg,
					messageCount: conv.messages.length,
					modified: conv.updatedAt ?? conv.createdAt ?? 0,
					...(editedAt ? { editedAt } : {}),
					pinned: Boolean(conv.pinned),
				});
				byCwd.set(conv.cwd, list);
			} catch {}
		}
	}
	for (const [cwd, list] of byCwd) {
		const existing = index.listSessions(cwd).sessions.some((s) => s.engine === engine);
		if (!existing) index.syncEngineSessions(engine, cwd, list);
	}
}

async function scanPiDir(index: UnifiedSessionIndex, agentDir?: string): Promise<void> {
	const root = piSessionsRoot() ?? (agentDir ? join(agentDir, "sessions") : undefined);
	if (!root) return;
	let subdirs: string[];
	try {
		subdirs = await readdir(root);
	} catch {
		return;
	}
	const byCwd = new Map<string, SessionSummary[]>();
	for (const sub of subdirs) {
		const subPath = join(root, sub);
		let files: string[];
		try {
			files = await readdir(subPath);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const full = join(subPath, file);
			try {
				const [cwd, st] = await Promise.all([readCwdFromSessionHeader(full), stat(full)]);
				if (!cwd) continue;
				const sessionId = basename(file, ".jsonl");
				const list = byCwd.get(cwd) ?? [];
				list.push({
					path: full,
					sessionId,
					cwd,
					firstMessage: "",
					messageCount: 1,
					modified: st.mtimeMs,
				});
				byCwd.set(cwd, list);
			} catch {}
		}
	}
	for (const [cwd, list] of byCwd) {
		const existing = index.listSessions(cwd).sessions.some((s) => s.engine === "pi");
		if (!existing) index.syncEngineSessions("pi", cwd, list);
	}
}

/**
 * 服务启动后的后台异步历史预导入：
 * 将磁盘上已有的 `pi` / `universal-sessions` 历史目录一次性补全到 `UnifiedSessionIndex`，
 * 仅填充尚未进入索引的项目-引擎组合，不阻塞服务启动且不覆盖运行期实时同步的数据。
 */
export async function bootstrapUnifiedSessionIndex(
	index: UnifiedSessionIndex,
	opts: UnifiedBootstrapOptions,
): Promise<void> {
	await Promise.allSettled([
		...UNIVERSAL_ENGINES.map((engine) => scanUniversalDir(index, opts.dataDir, engine)),
		scanPiDir(index, opts.agentDir),
	]);
	await index.flush();
}
