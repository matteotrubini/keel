/**
 * pi 引擎对话的导入适配器（`server/conversation-import` 的第六个来源）。
 *
 * 为什么 pi 也算「外部引擎」：它把会话写在自己的目录（`<agentDir>/sessions` 下按项目分桶，
 * 每份一个 jsonl，schema v3），与 keel-native 是两套格式。所以「导入」= 换适配器，不是复制自己。
 *
 * 解析器就住在本文件：pi 的格式属于**宿主侧知识**，keel 引擎不该认识它（曾经做过一个
 * `TranscriptStore` 形状的只读适配器，那是给「keel 就地续写 pi 会话」用的；那条产品路径被
 * 导入管线取代后已删除，见 P30）。
 *
 * 容忍度：坏尾行跳过（pi 正在写时最后一行可能不完整）；版本不认识 → 整份跳过；
 * `system` 提示词不进消息流（那是当时的现场，不是对话内容）。
 *
 * 边界：只读。原文件不动；`driverSessionId` 记 pi 的会话 id，方便回查来源。
 */
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UiContentBlock, UiMessage } from "../../protocol.js";
import { cleanImportedUserText, ImportedMessages, argumentsText } from "../messages.js";
import { summarize, toMillis } from "../jsonl.js";
import type { ImportSessionMeta, ImportSource } from "../types.js";

/** pi 的会话 schema 版本；不认识就不导（宁可少一份，也不把半懂的格式塞进对话）。 */
const SUPPORTED_PI_SCHEMA = 3;

/**
 * pi 会话根：`PI_CODING_AGENT_SESSION_DIR` 优先（与 `server/core/runtime/session-search.ts` 同口径），
 * 否则用默认布局 `~/.pi/agent/sessions`。
 */
export function piSessionsDir(): string {
	const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
	return override || join(homedir(), ".pi", "agent", "sessions");
}

interface PiRecord {
	type?: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string | number;
	message?: { role?: string; content?: unknown; [key: string]: unknown };
	summary?: unknown;
	[key: string]: unknown;
}

export class UnsupportedPiSessionError extends Error {
	readonly code = "unsupported_pi_session";
	constructor(readonly reason: string) {
		super(`Unsupported pi session: ${reason}`);
		this.name = "UnsupportedPiSessionError";
	}
}

/** 逐行解析（坏行跳过）并校验头部：返回会话 id、cwd 与全部记录。 */
function parsePiSession(text: string): { sessionId: string; cwd?: string; records: PiRecord[] } {
	const records: PiRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line) as PiRecord;
			if (record && typeof record === "object") records.push(record);
		} catch {
			// 坏尾行（被截断的追加）跳过：不该让整份历史读不出来。
		}
	}
	const header = records.find((record) => record.type === "session");
	if (!header) throw new UnsupportedPiSessionError("missing session header");
	if (Number(header.version) !== SUPPORTED_PI_SCHEMA) {
		throw new UnsupportedPiSessionError(`schema v${String(header.version ?? "none")}`);
	}
	return {
		sessionId: String(header.id ?? ""),
		cwd: typeof header.cwd === "string" ? header.cwd : undefined,
		records,
	};
}

function textBlocks(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content.flatMap((block) => {
		if (!block || typeof block !== "object") return [];
		const item = block as Record<string, unknown>;
		return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
	});
}

/** 列表扫描的读取上限：够拿到头部 + 首条用户消息，不必读完整份。 */
const LIST_HEAD_BYTES = 64 * 1024;

/**
 * 只读文件头（有界）：列表扫描用它。
 * 整行读取——截断点落在行中间时把最后半行丢掉，避免把半条消息解析成 `cwd`/标题。
 */
async function readHead(file: string, limit = LIST_HEAD_BYTES): Promise<string> {
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(limit);
		const { bytesRead } = await handle.read(buffer, 0, limit, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		if (bytesRead < limit) return text;
		const lastNewline = text.lastIndexOf("\n");
		return lastNewline > 0 ? text.slice(0, lastNewline) : text;
	} finally {
		await handle.close();
	}
}

/**
 * 会话文件按「项目目录」分桶：`sessions/--D--repo--/<ISO 时间戳>_<id>.jsonl`。
 *
 * 只列名字、不 stat：pi 的文件名前缀就是 ISO 时间戳，按名字倒序 = 最近优先。
 * （之前对每个文件 stat + 读头部，几千份历史时列表要 2.5s；mtime 只在我们真要返回候选时才取。）
 */
async function listPiFiles(): Promise<string[]> {
	const root = piSessionsDir();
	const files: string[] = [];
	let buckets: string[] = [];
	try {
		buckets = await readdir(root);
	} catch {
		return files;
	}
	for (const bucket of buckets) {
		let names: string[] = [];
		try {
			names = await readdir(join(root, bucket));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			files.push(join(root, bucket, name));
		}
	}
	return files.sort((a, b) => b.localeCompare(a));
}

/** 文件名里的会话 id 兜底（`<时间戳>_<id>.jsonl`），仅当头部缺 id 时用。 */
function idFromFileName(file: string): string {
	const base = file.split(/[\\/]/).pop() ?? "";
	return base.replace(/\.jsonl$/, "").replace(/^[^_]*_/, "");
}

export const piImportSource: ImportSource = {
	engine: "pi",

	available(): boolean {
		return true;
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const out: ImportSessionMeta[] = [];
		let attempts = 0;
		// 空会话 / 不可读的文件可能很多：最多尝试 limit 的若干倍，避免"扫不出一屏"。
		for (const file of await listPiFiles()) {
			if (out.length >= limit || attempts >= limit * 8) break;
			attempts += 1;
			let text = "";
			try {
				text = await readHead(file);
			} catch {
				continue;
			}
			let parsed: ReturnType<typeof parsePiSession>;
			try {
				parsed = parsePiSession(text);
			} catch {
				// 版本不认识 / 头部缺失：跳过这一份，不影响其它候选。
				continue;
			}
			// 没有 cwd 的会话不导入：keel 的对话必须能落到一个工作区。
			if (!parsed.cwd) continue;
			let firstUserText = "";
			let createdAt = 0;
			for (const record of parsed.records) {
				if (record.type !== "message" || record.message?.role !== "user") continue;
				if (!createdAt) createdAt = toMillis(record.timestamp) || toMillis(record.message.timestamp);
				const cleaned = cleanImportedUserText(textBlocks(record.message.content).join("\n")).trim();
				if (cleaned) {
					firstUserText = cleaned;
					break;
				}
			}
			if (!firstUserText) continue;
			const mtime = await stat(file)
				.then((info) => info.mtimeMs)
				.catch(() => 0);
			out.push({
				engine: "pi",
				externalId: parsed.sessionId || idFromFileName(file),
				title: summarize(firstUserText, 80),
				cwd: parsed.cwd,
				createdAt: createdAt || mtime,
				updatedAt: mtime,
				preview: summarize(firstUserText),
				sourcePath: file,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const parsed = parsePiSession(await readFile(meta.sourcePath, "utf8"));
		const messages = new ImportedMessages(`imp-pi-${meta.externalId}`);
		for (const record of parsed.records) {
			if (record.type !== "message" || !record.message) continue;
			const message = record.message;
			const timestamp = toMillis(record.timestamp) || toMillis(message.timestamp);
			const role = String(message.role ?? "");
			if (role === "user") {
				// 注入片段（AGENTS.md / system-reminder）由 `userText` 统一清洗掉。
				messages.userText(textBlocks(message.content), timestamp);
				continue;
			}
			if (role === "assistant") {
				const content: UiContentBlock[] = [];
				for (const raw of Array.isArray(message.content) ? message.content : []) {
					if (!raw || typeof raw !== "object") continue;
					const block = raw as Record<string, unknown>;
					if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
						content.push({ type: "text", text: block.text.trim() });
					} else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
						content.push({ type: "thinking", thinking: block.thinking.trim() });
					} else if (block.type === "tool_call") {
						content.push({
							type: "toolCall",
							id: String(block.callId ?? block.id ?? ""),
							name: String(block.name ?? "tool"),
							argumentsText: argumentsText(block.args ?? block.arguments),
						});
					}
				}
				if (content.length > 0) messages.push("assistant", content, timestamp);
				continue;
			}
			if (role === "toolResult" || role === "tool_result") {
				messages.toolResult(
					String(message.toolCallId ?? ""),
					textBlocks(message.content).join("\n"),
					message.isError === true,
					timestamp,
				);
			}
		}
		return messages.toArray();
	},
};
