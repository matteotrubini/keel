import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { QueuedPromptAttachment } from "./protocol-attachments.js";

export const DRAFT_TEXT_MAX = 20_000;
/** 一条草稿最多带多少条附件引用（与队列同口径：只存引用，不存字节）。 */
export const DRAFT_ATTACHMENTS_MAX = 64;
/** 附件引用的 JSON 上限：引用是小对象，超过说明塞进了内联字节，直接丢弃而不是撑坏草稿库。 */
export const DRAFT_ATTACHMENTS_JSON_MAX = 32_768;
export const DRAFT_TTL_MS = 30 * 24 * 3600 * 1000;

/**
 * 一条草稿 = 文字 + 附件引用，和一个输入框里的内容一一对应。
 *
 * 附件只留引用（路径 / 内容地址 hash / 区间 / 引用文本），内联 base64 一律不进这里：
 * 草稿库是「用户还没发出去的东西」，必须小到能随手写、随手读；图片本体归内容寻址附件库
 * （`attachment-store`，落 `dataDir/attachments`），与队列撤回/重投用的是同一份引用形状。
 */
export interface ComposerDraft {
	text: string;
	attachments: QueuedPromptAttachment[];
	ts: number;
	updatedAt: number;
}

/** 对外（快照 / 恢复）的草稿形状：没有 `updatedAt`，`attachments` 恒为数组。 */
export type ComposerDraftValue = Pick<ComposerDraft, "text" | "attachments" | "ts">;

export function sessionIdFromTranscriptPath(p: string): string | undefined {
	const base = basename(p);
	if (!base.endsWith(".jsonl")) return undefined;
	const noExt = base.slice(0, -".jsonl".length);
	const i = noExt.indexOf("_");
	if (i < 0 || i + 1 >= noExt.length) return undefined;
	return noExt.slice(i + 1);
}

export function normalizeDraftText(text: string): string | undefined {
	const t = (text ?? "").slice(0, DRAFT_TEXT_MAX);
	return t.trim() ? t : undefined;
}

const DRAFT_ATTACHMENT_MODES = new Set([
	"inline",
	"reference",
	"lines",
	"page",
	"conversation",
	"quote",
	"canvas",
	"terminal",
]);

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** 单条附件引用：只收已知字段，内联字节（`imageData` / `fileData`）一律丢掉。 */
function normalizeDraftAttachment(raw: unknown): QueuedPromptAttachment | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const o = raw as Record<string, unknown>;
	const out: QueuedPromptAttachment = { path: typeof o.path === "string" ? o.path : "" };
	const mode = str(o.mode);
	if (mode && DRAFT_ATTACHMENT_MODES.has(mode)) out.mode = mode as QueuedPromptAttachment["mode"];
	const name = str(o.name);
	if (name) out.name = name;
	const hash = str(o.attachmentHash);
	if (hash && /^[a-f0-9]{64}$/i.test(hash)) {
		out.attachmentHash = hash;
		const url = str(o.attachmentUrl);
		if (url) out.attachmentUrl = url;
	}
	const mimeType = str(o.mimeType);
	if (mimeType) out.mimeType = mimeType;
	if (typeof o.size === "number" && Number.isFinite(o.size) && o.size >= 0) out.size = o.size;
	if (o.isDir === true) out.isDir = true;
	const terminalId = str(o.terminalId);
	if (terminalId) out.terminalId = terminalId;
	const conversationId = str(o.conversationId);
	if (conversationId) out.conversationId = conversationId;
	const sessionPath = str(o.sessionPath);
	if (sessionPath) out.sessionPath = sessionPath;
	const lines = o.lines as { start?: unknown; end?: unknown } | undefined;
	if (lines && typeof lines.start === "number" && typeof lines.end === "number") {
		out.lines = { start: lines.start, end: lines.end };
	}
	const quote = o.quote as Record<string, unknown> | undefined;
	if (quote && typeof quote === "object" && typeof quote.text === "string" && typeof quote.messageId === "string") {
		out.quote = {
			text: quote.text,
			messageId: quote.messageId,
			role: typeof quote.role === "string" ? quote.role : "assistant",
			...(str(quote.sessionId) ? { sessionId: str(quote.sessionId) } : {}),
		};
	}
	// 一条哪都指不到的引用恢复出来只会是空 chip：宁可不存。
	const addressable = Boolean(out.attachmentHash || out.path || out.quote || out.terminalId || out.conversationId);
	if (!addressable) return undefined;
	return out;
}

/** 附件引用的唯一归一化口：去内联字节、只留白名单字段、限条数与 JSON 体积。 */
export function normalizeDraftAttachments(input: unknown): QueuedPromptAttachment[] {
	if (!Array.isArray(input)) return [];
	const out: QueuedPromptAttachment[] = [];
	for (const raw of input) {
		if (out.length >= DRAFT_ATTACHMENTS_MAX) break;
		const item = normalizeDraftAttachment(raw);
		if (!item) continue;
		// 逐条加体积闸：单条引用超过整体上限时没必要再吞别的。
		if (JSON.stringify([...out, item]).length > DRAFT_ATTACHMENTS_JSON_MAX) break;
		out.push(item);
	}
	return out;
}

function isValidDraft(d: unknown): d is ComposerDraft {
	if (!d || typeof d !== "object") return false;
	const o = d as Record<string, unknown>;
	return typeof o.text === "string" && typeof o.ts === "number" && typeof o.updatedAt === "number";
}

function toDraftValue(d: ComposerDraft): ComposerDraftValue {
	return { text: d.text, attachments: d.attachments, ts: d.ts };
}

/** 库里读回来的 `attachments` 列：永远是坏数据可以容忍的 JSON（认不出就当没有）。 */
function parseStoredAttachments(raw: string | null | undefined): QueuedPromptAttachment[] {
	if (!raw) return [];
	try {
		return normalizeDraftAttachments(JSON.parse(raw));
	} catch {
		return [];
	}
}

function toDraftDbPath(filePath: string): string {
	const abs = resolve(filePath);
	if (/\.db$/i.test(abs)) return abs;
	return `${abs.replace(/\.json$/i, "")}.db`;
}

function openDraftsDb(dbPath: string): DatabaseSync {
	mkdirSync(dirname(dbPath), { recursive: true });
	const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new NodeDatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		CREATE TABLE IF NOT EXISTS composer_drafts (
			session_id TEXT PRIMARY KEY,
			text TEXT NOT NULL,
			ts INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			attachments TEXT NOT NULL DEFAULT '[]'
		);
	`);
	// 0.134 之前的库没有 attachments 列：就地补列（老行默认 `[]`，文字草稿照旧可读）。
	const columns = db.prepare("PRAGMA table_info(composer_drafts)").all() as Array<{ name?: unknown }>;
	if (!columns.some((c) => c.name === "attachments")) {
		db.exec("ALTER TABLE composer_drafts ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
	}
	return db;
}

interface DraftFileState {
	cache: Record<string, ComposerDraft> | null;
	clearedAt: Map<string, number>;
	/** 同一库只允许一条串行写链（多个 store 实例共用这份 state）。 */
	chain: Promise<unknown>;
}
const draftFiles = new Map<string, DraftFileState>();

export class ComposerDraftsStore {
	private readonly filePath: string;
	private readonly dbPath: string;
	private readonly state: DraftFileState;

	constructor(filePath: string) {
		this.filePath = resolve(filePath);
		this.dbPath = toDraftDbPath(this.filePath);
		const key = process.platform === "win32" ? this.dbPath.toLowerCase() : this.dbPath;
		let state = draftFiles.get(key);
		if (!state) {
			state = { cache: null, clearedAt: new Map(), chain: Promise.resolve() };
			draftFiles.set(key, state);
		}
		this.state = state;
	}

	private enqueue<T>(fn: () => T): Promise<T> {
		const next = this.state.chain.then(fn, fn);
		this.state.chain = next.catch(() => {});
		return next;
	}

	private readLegacyJson(now: number): Record<string, ComposerDraft> {
		let raw: Record<string, unknown> = {};
		try {
			raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, unknown>;
		} catch (error) {
			if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			try {
				renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
				console.warn(`[composer-drafts] 草稿文件解析失败，已改名留存：${this.filePath}（丢草稿可重打，不留坏副本）`);
			} catch (renameError) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw renameError;
			}
			return {};
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid composer drafts file");
		const kept: Record<string, ComposerDraft> = {};
		for (const [k, v] of Object.entries(raw)) {
			if (!isValidDraft(v)) continue;
			if (now - v.updatedAt > DRAFT_TTL_MS) continue;
			kept[k] = { ...v, attachments: normalizeDraftAttachments(v.attachments) };
		}
		return kept;
	}

	private async load(): Promise<Record<string, ComposerDraft>> {
		if (this.state.cache) return this.state.cache;
		return this.enqueue(() => {
			if (this.state.cache) return this.state.cache;
			const now = Date.now();
			const hasDb = existsSync(this.dbPath);
			if (!hasDb && this.filePath !== this.dbPath && existsSync(this.filePath)) {
				const migrated = this.readLegacyJson(now);
				const db = openDraftsDb(this.dbPath);
				try {
					const stmt = db.prepare(
						"INSERT OR REPLACE INTO composer_drafts (session_id, text, ts, updated_at, attachments) VALUES (?, ?, ?, ?, ?)",
					);
					db.exec("BEGIN IMMEDIATE");
					try {
						for (const [sid, d] of Object.entries(migrated)) {
							stmt.run(sid, d.text, d.ts, d.updatedAt, JSON.stringify(d.attachments));
						}
						db.exec("COMMIT");
					} catch (err) {
						try {
							db.exec("ROLLBACK");
						} catch {}
						throw err;
					}
				} finally {
					db.close();
				}
				if (existsSync(this.filePath)) {
					try {
						renameSync(this.filePath, `${this.filePath}.migrated`);
					} catch {}
				}
				this.state.cache = migrated;
				return migrated;
			}
			let db: DatabaseSync;
			try {
				db = openDraftsDb(this.dbPath);
			} catch {
				try {
					renameSync(this.dbPath, `${this.dbPath}.corrupt-${Date.now()}`);
				} catch {}
				db = openDraftsDb(this.dbPath);
			}
			try {
				db.prepare("DELETE FROM composer_drafts WHERE ? - updated_at > ?").run(now, DRAFT_TTL_MS);
				const rows = db
					.prepare("SELECT session_id, text, ts, updated_at, attachments FROM composer_drafts")
					.all() as Array<{
					session_id: string;
					text: string;
					ts: number;
					updated_at: number;
					attachments?: string | null;
				}>;
				const kept: Record<string, ComposerDraft> = {};
				for (const r of rows) {
					kept[r.session_id] = {
						text: r.text,
						attachments: parseStoredAttachments(r.attachments),
						ts: r.ts,
						updatedAt: r.updated_at,
					};
				}
				this.state.cache = kept;
				return kept;
			} finally {
				db.close();
			}
		});
	}

	private writeRow(sessionId: string, draft: ComposerDraft | null): Promise<void> {
		return this.enqueue(() => {
			const db = openDraftsDb(this.dbPath);
			try {
				if (draft) {
					db.prepare(
						"INSERT OR REPLACE INTO composer_drafts (session_id, text, ts, updated_at, attachments) VALUES (?, ?, ?, ?, ?)",
					).run(sessionId, draft.text, draft.ts, draft.updatedAt, JSON.stringify(draft.attachments));
				} else {
					db.prepare("DELETE FROM composer_drafts WHERE session_id = ?").run(sessionId);
				}
			} finally {
				db.close();
			}
			const next = { ...(this.state.cache ?? {}) };
			if (draft) next[sessionId] = draft;
			else delete next[sessionId];
			this.state.cache = next;
		});
	}

	/** 同步读内存镜像：快照构建等同步路径用（不触发磁盘读）。 */
	peek(sessionId: string): ComposerDraftValue | undefined {
		if (!sessionId) return undefined;
		const d = this.state.cache?.[sessionId];
		return d ? toDraftValue(d) : undefined;
	}

	/** 构造即预加载：`peek()` 在加载完成前返回空，避免首屏快照等待磁盘。 */
	warm(): void {
		void this.load().catch(() => {});
	}

	async get(sessionId: string): Promise<ComposerDraftValue | undefined> {
		if (!sessionId) return undefined;
		const d = (await this.load())[sessionId];
		return d ? toDraftValue(d) : undefined;
	}

	/**
	 * 写一条草稿：文字与附件是同一条记录、同一个 ts。两边都空才算删（只有附件也要存）。
	 * 附件在这里再过一道 `normalizeDraftAttachments`：线上来的内联 base64 一律不落库。
	 */
	async save(sessionId: string, text: string, ts: number, attachments: unknown = []): Promise<void> {
		if (!sessionId || !Number.isFinite(ts)) return;
		const cut = this.state.clearedAt.get(sessionId);
		if (cut !== undefined && ts <= cut) return;
		const map = await this.load();
		const prev = map[sessionId];
		if (prev && prev.ts > ts) return;
		const norm = normalizeDraftText(text);
		const refs = normalizeDraftAttachments(attachments);
		if (norm === undefined && refs.length === 0) {
			if (map[sessionId] !== undefined) {
				await this.writeRow(sessionId, null);
			}
			this.state.clearedAt.set(sessionId, ts);
			return;
		}
		const storedText = norm ?? "";
		if (prev && prev.ts === ts && prev.text === storedText && JSON.stringify(prev.attachments) === JSON.stringify(refs))
			return;
		await this.writeRow(sessionId, { text: storedText, attachments: refs, ts, updatedAt: Date.now() });
	}

	async clear(sessionId: string): Promise<void> {
		if (!sessionId) return;
		const map = await this.load();
		const prevTs = map[sessionId]?.ts ?? 0;
		if (map[sessionId] !== undefined) {
			await this.writeRow(sessionId, null);
		}
		this.state.clearedAt.set(sessionId, Math.max(this.state.clearedAt.get(sessionId) ?? 0, prevTs, Date.now()));
	}

	async pruneSessionFile(sessionPath: string): Promise<void> {
		const id = sessionIdFromTranscriptPath(sessionPath);
		if (id) await this.clear(id);
	}
}
