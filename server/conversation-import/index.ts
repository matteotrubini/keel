import { randomUUID } from "node:crypto";
import type { UiMessage } from "../protocol.js";
import type { UniversalConversation } from "../universal/universal-types.js";
import { UniversalSessionStore } from "../universal/session-store.js";
import { normalizePathKey } from "../core/runtime/projects-schema.js";
import { parseExportedTranscript } from "./export.js";
import { agyImportSource } from "./engines/agy.js";
import { claudeImportSource } from "./engines/claude.js";
import { codexImportSource } from "./engines/codex.js";
import { dshImportSource } from "./engines/dsh.js";
import { opencodeImportSource } from "./engines/opencode.js";
import { piImportSource } from "./engines/pi.js";
import { IMPORT_ENGINES, type ImportEngineId, type ImportSessionMeta, type ImportSource } from "./types.js";

export { IMPORT_ENGINES, isImportEngineId } from "./types.js";
export type { ImportEngineId, ImportSessionMeta, ImportSource } from "./types.js";

/** 每次扫描/导入的候选上限：外部引擎目录可能很大，一次请求只做有界的一份。 */
export const MAX_SCAN_SESSIONS = 200;
export const MAX_IMPORT_PER_REQUEST = 100;

/** 引擎 → 适配器。新增引擎只在这里多一行，路由与 UI 自动跟上。 */
const SOURCES: Record<ImportEngineId, ImportSource> = {
	claude: claudeImportSource,
	codex: codexImportSource,
	agy: agyImportSource,
	opencode: opencodeImportSource,
	dsh: dshImportSource,
	pi: piImportSource,
};

export interface ImportEngineInfo {
	engine: ImportEngineId;
	/** 本机是否存在可读的 transcript 存储。 */
	available: boolean;
}

export function importEngineInfos(): ImportEngineInfo[] {
	return IMPORT_ENGINES.map((engine) => ({ engine, available: SOURCES[engine].available() }));
}

export type ImportStatus = "new" | "behind" | "same";

export interface ImportCandidate extends ImportSessionMeta {
	/** 已导入到 keel 的那条对话 id（未导入时缺省）。 */
	importedId?: string;
	/** new=还没导入；behind=引擎侧更新更晚；same=已一致。 */
	status: ImportStatus;
}

export interface ScanOptions {
	dataDir: string;
	engine: ImportEngineId;
	/** 只保留该目录下的会话（按路径规范化比较）；缺省表示全部项目。 */
	cwd?: string;
	limit?: number;
}

export interface ScanResult {
	engine: ImportEngineId;
	available: boolean;
	candidates: ImportCandidate[];
	/** 扫描层面的整体问题（例如 SQLite 不可用），给 UI 直接展示。 */
	warning?: string;
}

function clampLimit(value: number | undefined, max: number, fallback: number): number {
	if (!Number.isFinite(value ?? NaN)) return fallback;
	return Math.max(1, Math.min(max, Math.floor(value as number)));
}

/** 同一引擎同目录下「引擎原生会话 ID → keel 对话」的映射：导入去重的唯一判据。 */
function existingByDriverSession(store: UniversalSessionStore, cwd: string): Map<string, UniversalConversation> {
	const map = new Map<string, UniversalConversation>();
	for (const conv of store.listConversations(cwd)) {
		if (conv.driverSessionId) map.set(conv.driverSessionId, conv);
	}
	return map;
}

function statusOf(meta: ImportSessionMeta, existing: UniversalConversation | undefined): ImportStatus {
	if (!existing) return "new";
	// 引擎侧最后写入时间比 keel 里的更新时间更晚 → 外面续聊过，需要覆盖。
	return (existing.updatedAt ?? 0) + 1000 < meta.updatedAt ? "behind" : "same";
}

export async function scanImportCandidates(options: ScanOptions): Promise<ScanResult> {
	const limit = clampLimit(options.limit, MAX_SCAN_SESSIONS, MAX_SCAN_SESSIONS);
	const source = SOURCES[options.engine];
	if (!source.available()) {
		return { engine: options.engine, available: false, candidates: [] };
	}
	let listed: ImportSessionMeta[];
	try {
		listed = await source.list(limit);
	} catch (error) {
		return {
			engine: options.engine,
			available: true,
			candidates: [],
			warning: error instanceof Error ? error.message : String(error),
		};
	}
	const wanted = options.cwd ? normalizePathKey(options.cwd) : "";
	const filtered = listed.filter((meta) => {
		if (!meta.cwd) return false;
		if (wanted && normalizePathKey(meta.cwd) !== wanted) return false;
		return true;
	});
	const store = new UniversalSessionStore(options.dataDir, options.engine);
	const cache = new Map<string, Map<string, UniversalConversation>>();
	const candidates: ImportCandidate[] = [];
	for (const meta of filtered) {
		const cwdKey = normalizePathKey(meta.cwd);
		let index = cache.get(cwdKey);
		if (!index) {
			index = existingByDriverSession(store, meta.cwd);
			cache.set(cwdKey, index);
		}
		const existing = index.get(meta.externalId);
		candidates.push({
			...meta,
			...(existing ? { importedId: existing.id } : {}),
			status: statusOf(meta, existing),
		});
	}
	candidates.sort((a, b) => b.updatedAt - a.updatedAt);
	return { engine: options.engine, available: true, candidates };
}

export interface ApplyImportOptions {
	dataDir: string;
	engine: ImportEngineId;
	externalIds: readonly string[];
}

export interface AppliedImport {
	externalId: string;
	id: string;
	title: string;
	cwd: string;
	/** `new` = 新建；`behind` = 原地刷新；`same` = 已一致未改动。 */
	status: ImportStatus;
	messages: number;
}

export interface ApplyImportResult {
	engine: ImportEngineId;
	applied: AppliedImport[];
	failed: { externalId: string; error: string }[];
}

/**
 * 把选中的引擎会话写进 keel 的 universal 存储（`dataDir/universal-sessions/<engine>/…`）。
 *
 * 三条不可动摇的规矩：
 * 1. **只在引擎自己的 cwd 下落地**：resume 靠「同目录 + 原生会话 ID」定位转录，写到别的项目等于断链；
 * 2. **保留 `driverSessionId`**：导入后接着聊仍然走引擎原生 `--resume`（issue #1053 的做法）；
 * 3. **原地覆盖只刷新正文**：已有对话的 id / 标题 / 置顶沿用，避免导入把用户整理过的左栏重置。
 */
export async function applyConversationImport(options: ApplyImportOptions): Promise<ApplyImportResult> {
	const source = SOURCES[options.engine];
	const wanted = new Set(options.externalIds.slice(0, MAX_IMPORT_PER_REQUEST));
	const result: ApplyImportResult = { engine: options.engine, applied: [], failed: [] };
	if (wanted.size === 0) return result;
	if (!source.available()) {
		for (const externalId of wanted) result.failed.push({ externalId, error: "engine store not found" });
		return result;
	}
	const scanned = await scanImportCandidates({ dataDir: options.dataDir, engine: options.engine });
	const byId = new Map(scanned.candidates.map((candidate) => [candidate.externalId, candidate]));
	const store = new UniversalSessionStore(options.dataDir, options.engine);
	const existingCache = new Map<string, Map<string, UniversalConversation>>();
	for (const externalId of wanted) {
		const meta = byId.get(externalId);
		if (!meta) {
			result.failed.push({ externalId, error: "session not found in engine store" });
			continue;
		}
		const cwdKey = normalizePathKey(meta.cwd);
		let index = existingCache.get(cwdKey);
		if (!index) {
			index = existingByDriverSession(store, meta.cwd);
			existingCache.set(cwdKey, index);
		}
		const existing = index.get(externalId);
		const status = statusOf(meta, existing);
		if (status === "same") {
			result.applied.push({
				externalId,
				id: existing!.id,
				title: existing!.title,
				cwd: meta.cwd,
				status,
				messages: existing!.messages.length,
			});
			continue;
		}
		let messages: UiMessage[];
		try {
			messages = await source.read(meta);
		} catch (error) {
			result.failed.push({
				externalId,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		if (messages.length === 0) {
			result.failed.push({ externalId, error: "transcript has no readable messages" });
			continue;
		}
		const conv: UniversalConversation = {
			engine: options.engine,
			cwd: meta.cwd,
			id: existing?.id ?? randomUUID(),
			title: existing?.title || meta.title || "Imported conversation",
			driverSessionId: externalId,
			createdAt: existing?.createdAt ?? (meta.createdAt || meta.updatedAt || Date.now()),
			updatedAt: Math.max(meta.updatedAt || 0, existing?.updatedAt ?? 0, messages[messages.length - 1]?.timestamp ?? 0),
			messages,
			...(existing?.pinned ? { pinned: true } : {}),
		};
		try {
			await store.saveConversation(meta.cwd, conv);
		} catch (error) {
			result.failed.push({ externalId, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		index.set(externalId, conv);
		result.applied.push({
			externalId,
			id: conv.id,
			title: conv.title,
			cwd: meta.cwd,
			status,
			messages: messages.length,
		});
	}
	return result;
}

/**
 * 导出件回导（Markdown 或中性 JSONL）：文本 → 一条新对话。
 *
 * 为什么放在这里：它与「外部引擎导入」共用同一条落库路径（`UniversalSessionStore` +
 * `pendingContextRebuild`），只是来源从"某个引擎的目录"变成"一段文本"。于是
 * 「导出带走 → 在另一台机器导入回来」不需要任何引擎私有格式。
 *
 * 边界：不猜引擎——`engine` 由调用方给（客户端知道当前用哪个引擎看这条对话）。
 */
export interface ImportNeutralOptions {
	readonly dataDir: string;
	readonly engine: string;
	readonly cwd: string;
	readonly text: string;
	readonly title?: string;
}

export interface ImportNeutralResult {
	readonly id: string;
	readonly title: string;
	readonly messages: number;
}

export const MAX_NEUTRAL_TEXT_BYTES = 4 * 1024 * 1024;

export async function importNeutralTranscript(options: ImportNeutralOptions): Promise<ImportNeutralResult> {
	if (options.text.length > MAX_NEUTRAL_TEXT_BYTES) {
		throw new Error(`neutral transcript is too large (> ${MAX_NEUTRAL_TEXT_BYTES} bytes)`);
	}
	// 自动识别：Markdown 导出件（首行 `# 标题`）与中性 JSONL 都收。
	const messages = parseExportedTranscript(options.text, "neutral");
	if (messages.length === 0) throw new Error("neutral transcript has no readable messages");

	const store = new UniversalSessionStore(options.dataDir, options.engine);
	const firstUser = messages.find((message) => message.role === "user");
	const title =
		options.title?.trim() ||
		(typeof firstUser?.content?.[0] === "object" && firstUser.content[0]?.type === "text"
			? String(firstUser.content[0].text).slice(0, 80)
			: "Imported transcript");
	const now = Date.now();
	const conv: UniversalConversation = {
		engine: options.engine,
		cwd: options.cwd,
		id: randomUUID(),
		title,
		createdAt: messages[0]?.timestamp ?? now,
		updatedAt: messages.at(-1)?.timestamp ?? now,
		messages,
		// 没有 driverSessionId：下一轮由宿主按本地消息重建上下文（与回滚后的路径同一条）。
		pendingContextRebuild: true,
	};
	await store.saveConversation(options.cwd, conv);
	return { id: conv.id, title: conv.title, messages: messages.length };
}
