/**
 * Claude Code 适配器：`~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`。
 *
 * 一条 JSONL 一行一个 entry，`message.content` 是 Anthropic 的块数组；
 * 工具结果不是独立的 `tool` 角色，而是**一条 user entry 里的 `tool_result` 块**——
 * 写成 `role: "tool"` 会被引擎当成用户发言，读回来就对不上了。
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
import { argumentsText, cleanAssistantText, cleanUserText, summarize, textFromContent } from "../text.js";
import { MessageCollector, messageText } from "../collect.js";
import { sanitizeClaudeProjectKey } from "../locator.js";
import { stableUuid, targetSessionId } from "../ids.js";

export const CLAUDE_ENGINE = "claude";

const PEEK_LINES = 40;

interface ClaudeEntry extends Record<string, unknown> {
	type?: string;
	message?: Record<string, unknown>;
	timestamp?: string;
	cwd?: string;
	sessionId?: string;
	uuid?: string;
	parentUuid?: string | null;
}

function projectDir(root: string, cwd: string): string {
	return `${root}/${sanitizeClaudeProjectKey(cwd)}`;
}

async function peek(
	file: string,
	files: FilePort,
): Promise<{ cwd: string; firstUserText: string; at: number } | undefined> {
	let cwd = "";
	let firstUserText = "";
	let at = 0;
	let lines = 0;
	await readJsonLines(
		files,
		file,
		(entry) => {
			const row = entry as ClaudeEntry;
			if (!at) at = toMillis(row.timestamp);
			if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
			if (!firstUserText && row.type === "user" && row.isSidechain !== true && row.isMeta !== true) {
				const message = asRecord(row.message);
				firstUserText = cleanUserText(textFromContent(message?.content));
			}
			lines += 1;
			return !(cwd && firstUserText) && lines < PEEK_LINES;
		},
		{ maxBytes: 4 * 1024 * 1024 },
	);
	return cwd ? { cwd, firstUserText, at } : undefined;
}

const source: ConversationSource = {
	async list(limit, ctx): Promise<SourceSessionMeta[]> {
		if (!ctx.root) return [];
		const files: { path: string; mtimeMs: number }[] = [];
		for (const dir of await ctx.files.listDir(ctx.root)) {
			if (!dir.isDir) continue;
			for (const entry of await ctx.files.listDir(`${ctx.root}/${dir.name}`)) {
				if (entry.isDir || !entry.name.endsWith(".jsonl")) continue;
				const path = `${ctx.root}/${dir.name}/${entry.name}`;
				const stat = await ctx.files.stat(path);
				if (!stat || stat.size === 0) continue;
				files.push({ path, mtimeMs: stat.mtimeMs });
			}
		}
		files.sort((a, b) => b.mtimeMs - a.mtimeMs);
		const out: SourceSessionMeta[] = [];
		for (const file of files) {
			if (out.length >= limit) break;
			const peeked = await peek(file.path, ctx.files);
			if (!peeked?.cwd || !peeked.firstUserText) continue;
			out.push({
				engine: CLAUDE_ENGINE,
				externalId: file.path.slice(file.path.lastIndexOf("/") + 1).replace(/\.jsonl$/, ""),
				title: summarize(peeked.firstUserText),
				cwd: peeked.cwd,
				createdAt: peeked.at || file.mtimeMs,
				updatedAt: file.mtimeMs,
				sourcePath: file.path,
			});
		}
		return out;
	},

	async *read(meta, ctx) {
		const messages = new MessageCollector(`imp-${CLAUDE_ENGINE}-${meta.externalId}`);
		await readJsonLines(ctx.files, meta.sourcePath, (entry) => {
			const row = entry as ClaudeEntry;
			if (row.isSidechain === true || row.isMeta === true) return;
			if (row.type !== "user" && row.type !== "assistant") return;
			const message = asRecord(row.message);
			if (!message) return;
			const at = toMillis(row.timestamp);
			const model = asString(message.model);
			const extra = model ? { model } : undefined;

			if (typeof message.content === "string") {
				const text = row.type === "user" ? cleanUserText(message.content) : cleanAssistantText(message.content);
				if (text) messages.text(row.type === "user" ? "user" : "assistant", text, at, extra);
				return;
			}

			const blocks: Block[] = [];
			const userParts: string[] = [];
			for (const raw of asArray(message.content)) {
				const item = asRecord(raw);
				if (!item) continue;
				if (item.type === "text" && typeof item.text === "string") {
					if (row.type === "user") {
						const text = cleanUserText(item.text);
						if (text) userParts.push(text);
					} else {
						const text = cleanAssistantText(item.text);
						if (text) blocks.push({ type: "text", text });
					}
					continue;
				}
				if (item.type === "thinking" && typeof item.thinking === "string") {
					const thinking = item.thinking.trim();
					// 签名缺失的 thinking 不能回写（Anthropic 会拒载），但读的时候保留——它确实是模型说过的。
					if (thinking) blocks.push({ type: "thinking", thinking });
					continue;
				}
				if (item.type === "tool_use") {
					blocks.push({
						type: "toolCall",
						id: asString(item.id),
						name: asString(item.name) || "tool",
						argumentsText: argumentsText(item.input),
					});
					continue;
				}
				if (item.type === "tool_result") {
					const callId = asString(item.tool_use_id);
					const output = textFromContent(item.content) || (item.is_error === true ? "error" : "");
					messages.toolResult(callId, output, item.is_error === true, at);
				}
			}
			if (row.type === "user") {
				if (userParts.length > 0) messages.text("user", userParts.join("\n"), at);
				return;
			}
			messages.push("assistant", blocks, at, extra);
		});
		yield* messages.toArray();
	},
};

const capabilities = {
	native: true,
	blocks: { thinking: false, toolCall: true, toolResult: true, image: false },
} as const;

function blocksToContent(message: MessageRecord): Record<string, unknown>[] {
	const content: Record<string, unknown>[] = [];
	for (const block of message.blocks) {
		if (block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
			content.push({ type: "text", text: (block as { text: string }).text });
			continue;
		}
		if (block.type === "toolCall") content.push({ type: "tool_use" as const, ...toolUseOf(block) });
	}
	return content;
}

function toolUseOf(block: Block): Record<string, unknown> {
	const call = block as { id?: string; name?: string; argumentsText?: string };
	let input: unknown = {};
	const text = call.argumentsText ?? "";
	if (text.trim()) {
		try {
			input = JSON.parse(text);
		} catch {
			input = { raw: text };
		}
	}
	return { id: call.id ?? "", name: call.name ?? "tool", input };
}

function entryFor(
	record: ConversationRecord,
	message: MessageRecord,
	identity: { sessionId: string; uuid: string; parentUuid: string | null },
): Record<string, unknown> | undefined {
	const base = {
		sessionId: identity.sessionId,
		uuid: identity.uuid,
		parentUuid: identity.parentUuid,
		cwd: record.cwd,
		timestamp: new Date(message.at).toISOString(),
	};
	if (message.role === "user") {
		const text = messageText(message);
		if (!text) return undefined;
		return { type: "user", message: { role: "user", content: [{ type: "text", text }] }, ...base };
	}
	if (message.role === "tool") {
		const call = message.blocks.find((block) => block.type === "toolResult") as
			{ callId?: string; isError?: boolean } | undefined;
		if (!call?.callId) return undefined;
		const text = messageText(message);
		return {
			type: "user",
			message: {
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: call.callId, content: text, ...(call.isError ? { is_error: true } : {}) },
				],
			},
			...base,
		};
	}
	if (message.role === "assistant") {
		const content = blocksToContent(message);
		if (content.length === 0) return undefined;
		return {
			type: "assistant",
			message: { role: "assistant", content, ...(message.model ? { model: message.model } : {}) },
			...base,
		};
	}
	// system 在 Claude 转录里没有对应角色：不写（也不假装有一条）。
	return undefined;
}

const sink: ConversationSink = {
	capabilities,

	async plan(record, ctx): Promise<SinkPlan | null> {
		if (!ctx.root) return null;
		const prepared = prepareForTarget(record.messages, capabilities.blocks);
		const sessionId = targetSessionId(ctx.existingSessionId, `${record.id}:${CLAUDE_ENGINE}`);
		const targetPath = `${projectDir(ctx.root, record.cwd)}/${sessionId}.jsonl`;
		return {
			engine: CLAUDE_ENGINE,
			targetPath,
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
		let parentUuid: string | null = null;
		for (const [index, message] of prepared.messages.entries()) {
			const uuid = stableUuid(`${record.id}:${CLAUDE_ENGINE}:${plan.targetSessionId}:${index}`);
			const entry = entryFor(record, message, { sessionId: plan.targetSessionId, uuid, parentUuid });
			if (!entry) continue;
			lines.push(jsonLine(entry));
			parentUuid = uuid;
		}
		await ctx.files.writeFile(ctx.tmpPath, lines.join(""));
		return {
			engine: CLAUDE_ENGINE,
			targetPath: plan.targetPath,
			targetSessionId: plan.targetSessionId,
			bytes: Buffer.byteLength(lines.join("")),
			messages: prepared.messages.length,
			dropped: prepared.dropped,
		};
	},
};

/**
 * R 级还原：把归档里带过来的原样字节落到该引擎的项目目录。
 *
 * 只做「搬」不做「改」——转录里的 `sessionId` 必须与文件名本来就一致（它是原件）。
 * 发现不一致就返回 `null`：宁可不还原，也不许留一份引擎读不出来的文件。
 */
async function restore(
	transcript: BundledTranscript,
	record: ConversationRecord,
	ctx: { root: string | null; files: FilePort; tmpPath: string },
): Promise<SinkReceipt | null> {
	if (!ctx.root || transcript.engine !== CLAUDE_ENGINE || !transcript.sessionId) return null;
	const firstLine = transcript.text.split("\n").find((line) => line.trim().length > 0);
	let header: ClaudeEntry | undefined;
	try {
		header = firstLine ? (JSON.parse(firstLine) as ClaudeEntry) : undefined;
	} catch {
		return null;
	}
	if (header?.sessionId && header.sessionId !== transcript.sessionId) return null;
	const targetPath = `${projectDir(ctx.root, record.cwd)}/${transcript.sessionId}.jsonl`;
	await ctx.files.writeFile(ctx.tmpPath, transcript.text);
	return {
		engine: CLAUDE_ENGINE,
		targetPath,
		targetSessionId: transcript.sessionId,
		bytes: Buffer.byteLength(transcript.text),
		messages: record.messages.length,
		dropped: emptyDropped(),
	};
}

export function createClaudeAdapter(): EngineAdapter {
	return { id: CLAUDE_ENGINE, source, sink: { ...sink, restore } };
}
