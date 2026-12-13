/**
 * Codex 适配器：`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`。
 *
 * 第一行必须是 `session_meta`（id / cwd / timestamp 都在这儿），之后的每行是
 * `response_item`；工具调用与结果是 `function_call` / `function_call_output` 两条独立记录。
 */
import type {
	BundledTranscript,
	ConversationSink,
	ConversationSource,
	EngineAdapter,
	FilePort,
	SinkContext,
} from "../ports.js";
import type { Block, ConversationRecord, MessageRecord, SinkPlan, SinkReceipt, SourceSessionMeta } from "../types.js";
import { emptyDropped } from "../types.js";
import { prepareForTarget } from "../normalize.js";
import { asArray, asRecord, asString, jsonLine, readJsonLines, toMillis } from "../jsonl.js";
import { argumentsText, cleanAssistantText, cleanUserText, summarize } from "../text.js";
import { MessageCollector, messageText } from "../collect.js";
import { targetSessionId } from "../ids.js";

export const CODEX_ENGINE = "codex";

interface CodexEntry extends Record<string, unknown> {
	type?: string;
	payload?: Record<string, unknown>;
	timestamp?: string;
}

const source: ConversationSource = {
	async list(limit, ctx): Promise<SourceSessionMeta[]> {
		if (!ctx.root) return [];
		const files: { path: string; mtimeMs: number }[] = [];
		const walk = async (dir: string, depth: number): Promise<void> => {
			if (depth > 4) return;
			for (const entry of await ctx.files.listDir(dir)) {
				const path = `${dir}/${entry.name}`;
				if (entry.isDir) {
					await walk(path, depth + 1);
					continue;
				}
				if (!entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
				const stat = await ctx.files.stat(path);
				if (stat && stat.size > 0) files.push({ path, mtimeMs: stat.mtimeMs });
			}
		};
		await walk(ctx.root, 0);
		files.sort((a, b) => b.mtimeMs - a.mtimeMs);

		const out: SourceSessionMeta[] = [];
		for (const file of files) {
			if (out.length >= limit) break;
			const meta = await peek(file.path, ctx.files);
			if (!meta?.cwd || !meta.firstUserText) continue;
			out.push({
				engine: CODEX_ENGINE,
				externalId: meta.id,
				title: summarize(meta.firstUserText),
				cwd: meta.cwd,
				createdAt: meta.at || file.mtimeMs,
				updatedAt: file.mtimeMs,
				sourcePath: file.path,
			});
		}
		return out;
	},

	async *read(meta, ctx) {
		const messages = new MessageCollector(`imp-${CODEX_ENGINE}-${meta.externalId}`);
		await readJsonLines(ctx.files, meta.sourcePath, (entry) => {
			const row = entry as CodexEntry;
			if (row.type !== "response_item") return;
			const payload = asRecord(row.payload);
			if (!payload) return;
			const at = toMillis(row.timestamp);
			const type = asString(payload.type);

			if (type === "message") {
				const role = asString(payload.role);
				if (role !== "user" && role !== "assistant") return;
				const parts: string[] = [];
				for (const raw of asArray(payload.content)) {
					const item = asRecord(raw);
					if (!item || typeof item.text !== "string") continue;
					const text = role === "user" ? cleanUserText(item.text) : cleanAssistantText(item.text);
					if (text) parts.push(text);
				}
				if (parts.length === 0) return;
				messages.text(role, parts.join("\n"), at);
				return;
			}
			if (type === "function_call" || type === "custom_tool_call") {
				const callId = asString(payload.call_id) || asString(payload.id);
				const args = payload.arguments ?? payload.input;
				messages.push(
					"assistant",
					[
						{
							type: "toolCall",
							id: callId,
							name: asString(payload.name) || "tool",
							argumentsText: argumentsText(args),
						},
					],
					at,
				);
				return;
			}
			if (type === "function_call_output" || type === "custom_tool_call_output") {
				const callId = asString(payload.call_id);
				const output = typeof payload.output === "string" ? payload.output : argumentsText(payload.output);
				messages.toolResult(callId, cleanAssistantText(output), false, at);
			}
		});
		yield* messages.toArray();
	},
};

async function peek(
	file: string,
	files: FilePort,
): Promise<{ id: string; cwd: string; at: number; firstUserText: string } | undefined> {
	let id = "";
	let cwd = "";
	let at = 0;
	let firstUserText = "";
	await readJsonLines(
		files,
		file,
		(entry) => {
			const row = entry as CodexEntry;
			if (row.type === "session_meta" && !id) {
				const payload = asRecord(row.payload);
				if (!payload) return;
				id = asString(payload.id) || asString(payload.session_id);
				cwd = asString(payload.cwd);
				at = toMillis(payload.timestamp ?? row.timestamp);
				return;
			}
			if (!firstUserText && row.type === "response_item") {
				const payload = asRecord(row.payload);
				if (!payload || payload.type !== "message" || payload.role !== "user") return;
				const parts: string[] = [];
				for (const raw of asArray(payload.content)) {
					const item = asRecord(raw);
					if (item && typeof item.text === "string") parts.push(item.text);
				}
				firstUserText = cleanUserText(parts.join("\n"));
			}
			return !(id && firstUserText);
		},
		{ maxBytes: 4 * 1024 * 1024 },
	);
	return id && cwd ? { id, cwd, at, firstUserText } : undefined;
}

const capabilities = {
	native: true,
	blocks: { thinking: false, toolCall: true, toolResult: true, image: false },
} as const;

/** 日期目录与文件名都按会话创建时间算：Codex 靠目录分片定位，写错日期就等于换个分片。 */
function rolloutPath(root: string, record: ConversationRecord, sessionId: string): string {
	const date = new Date(record.createdAt || Date.now());
	const yyyy = String(date.getUTCFullYear());
	const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(date.getUTCDate()).padStart(2, "0");
	const stamp = new Date(record.createdAt || Date.now()).toISOString().replace(/[:.]/g, "-");
	return `${root}/${yyyy}/${mm}/${dd}/rollout-${stamp}-${sessionId}.jsonl`;
}

function itemsFor(message: MessageRecord): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	if (message.role === "user") {
		const text = messageText(message);
		if (text) {
			out.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
		}
		return out;
	}
	if (message.role === "tool") {
		const call = message.blocks.find((block) => block.type === "toolResult") as { callId?: string } | undefined;
		if (!call?.callId) return out;
		out.push({ type: "function_call_output", call_id: call.callId, output: messageText(message) });
		return out;
	}
	if (message.role !== "assistant") return out;
	const texts: string[] = [];
	for (const block of message.blocks as Block[]) {
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			texts.push((block as { text: string }).text);
			continue;
		}
		if (block.type === "toolCall") {
			const call = block as { id?: string; name?: string; argumentsText?: string };
			out.push({
				type: "function_call",
				name: call.name ?? "tool",
				arguments: call.argumentsText ?? "",
				call_id: call.id ?? "",
			});
		}
	}
	if (texts.length > 0) {
		out.unshift({ type: "message", role: "assistant", content: [{ type: "output_text", text: texts.join("\n") }] });
	}
	return out;
}

const sink: ConversationSink = {
	capabilities,

	async plan(record, ctx): Promise<SinkPlan | null> {
		if (!ctx.root) return null;
		const prepared = prepareForTarget(record.messages, capabilities.blocks);
		const sessionId = targetSessionId(ctx.existingSessionId, `${record.id}:${CODEX_ENGINE}`);
		return {
			engine: CODEX_ENGINE,
			targetPath: rolloutPath(ctx.root, record, sessionId),
			targetSessionId: sessionId,
			mode: "synthesize",
			dropped: prepared.dropped,
			messages: prepared.messages.length,
			approxBytes: Buffer.byteLength(JSON.stringify(prepared.messages)),
			warnings: [],
		};
	},

	async write(record, plan, ctx: SinkContext): Promise<SinkReceipt> {
		const prepared = prepareForTarget(record.messages, capabilities.blocks);
		const lines: string[] = [];
		const headerAt = new Date(record.createdAt || Date.now()).toISOString();
		lines.push(
			jsonLine({
				timestamp: headerAt,
				type: "session_meta",
				payload: { id: plan.targetSessionId, timestamp: headerAt, cwd: record.cwd },
			}),
		);
		for (const message of prepared.messages) {
			for (const item of itemsFor(message)) {
				lines.push(jsonLine({ timestamp: new Date(message.at).toISOString(), type: "response_item", payload: item }));
			}
		}
		const body = lines.join("");
		await ctx.files.writeFile(ctx.tmpPath, body);
		return {
			engine: CODEX_ENGINE,
			targetPath: plan.targetPath,
			targetSessionId: plan.targetSessionId,
			bytes: Buffer.byteLength(body),
			messages: prepared.messages.length,
			dropped: prepared.dropped,
		};
	},
};

/**
 * R 级还原：Codex 的 rollout 文件名带日期分片，落点由会话时间重算；
 * 转录里的 `session_meta.id` 必须与归档记录的一致（原件不改写）。
 */
async function restore(
	transcript: BundledTranscript,
	record: ConversationRecord,
	ctx: { root: string | null; files: FilePort; tmpPath: string },
): Promise<SinkReceipt | null> {
	if (!ctx.root || transcript.engine !== CODEX_ENGINE || !transcript.sessionId) return null;
	const firstLine = transcript.text.split("\n").find((line) => line.trim().length > 0);
	let metaId = "";
	try {
		const header = firstLine ? (JSON.parse(firstLine) as CodexEntry) : undefined;
		const payload = asRecord(header?.payload);
		metaId = asString(payload?.id) || asString(payload?.session_id);
	} catch {
		return null;
	}
	if (metaId && metaId !== transcript.sessionId) return null;
	const targetPath = rolloutPath(ctx.root, record, transcript.sessionId);
	await ctx.files.writeFile(ctx.tmpPath, transcript.text);
	return {
		engine: CODEX_ENGINE,
		targetPath,
		targetSessionId: transcript.sessionId,
		bytes: Buffer.byteLength(transcript.text),
		messages: record.messages.length,
		dropped: emptyDropped(),
	};
}

export function createCodexAdapter(): EngineAdapter {
	return { id: CODEX_ENGINE, source, sink: { ...sink, restore } };
}
