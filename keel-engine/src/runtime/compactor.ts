import type { PluginDef } from "../kernel/types.js";
import type { CoreMessage, ModelInfo, ModelRef, ModelTransport } from "../transport/types.js";

export interface CompactionInput {
	readonly messages: readonly CoreMessage[];
	readonly model: ModelRef;
	readonly transport: ModelTransport;
	readonly signal: AbortSignal;
	readonly customInstructions?: string;
	/** 会话 id：压缩请求与主回合必须走同一个 provider 会话（OpenCode 路由头）。 */
	readonly sessionId?: string;
}

export interface CompactionOutput {
	readonly summary: string;
	/** 压缩后仍需保留的尾部消息（按原顺序）。 */
	readonly keptMessages: readonly CoreMessage[];
	/** 保留的尾部消息条数（用于定位 transcript 的 keepFromId）。 */
	readonly keptCount: number;
}

export interface Compactor {
	shouldCompact(messages: readonly CoreMessage[], model?: ModelInfo, softCapTokens?: number): boolean;
	compact(input: CompactionInput): Promise<CompactionOutput>;
}

export interface DefaultCompactorOptions {
	/** 压缩时尽量保留的最近消息条数（默认 4）。 */
	readonly keepRecent?: number;
	/** 触发软上限压缩的上下文占比阈值（默认 0.8）。 */
	readonly softCapRatio?: number;
}

export function estimateTokens(messages: readonly CoreMessage[]): number {
	let chars = 0;
	for (const m of messages) {
		if (typeof m.content === "string") {
			chars += m.content.length;
		} else {
			for (const b of m.content) {
				if (b.type === "text") chars += b.text.length;
				else if (b.type === "thinking") chars += b.thinking.length;
				else if (b.type === "tool_call") chars += b.name.length + JSON.stringify(b.args).length;
			}
		}
	}
	return Math.ceil(chars / 4);
}

function formatForSummary(messages: readonly CoreMessage[]): string {
	const lines: string[] = [];
	for (const m of messages) {
		if (m.role === "user") {
			const text =
				typeof m.content === "string"
					? m.content
					: m.content
							.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
							.map((b) => b.text)
							.join("\n");
			lines.push(`User: ${text}`);
		} else if (m.role === "assistant") {
			const text = m.content
				.map((b) => (b.type === "text" ? b.text : b.type === "tool_call" ? `[tool_call:${b.name}]` : ""))
				.filter(Boolean)
				.join(" ");
			lines.push(`Assistant: ${text}`);
		} else if (m.role === "tool_result") {
			const text = m.content
				.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			lines.push(`Tool(${m.toolName}): ${text}`);
		}
	}
	return lines.join("\n");
}

/**
 * 寻找安全的尾部切分点：避免把 `tool_result` 与其前方的 `assistant(tool_call)` 拆开。
 */
function findSafeKeepStart(messages: readonly CoreMessage[], keepRecent: number): number {
	if (messages.length <= keepRecent) return 0;
	let start = messages.length - keepRecent;
	while (start > 0 && messages[start]!.role === "tool_result") {
		start--;
	}
	return start;
}

/**
 * 保守且可替换的默认压缩器：
 * - 将早期历史交由 ModelTransport 生成精简摘要，保留安全的尾部消息；
 * - 任何需要更复杂压缩策略的场景，只需在 Profile 里 `replace: { "core-compactor": ... }`。
 */
export class DefaultCompactor implements Compactor {
	private readonly keepRecent: number;
	private readonly softCapRatio: number;

	constructor(options: DefaultCompactorOptions = {}) {
		this.keepRecent = options.keepRecent ?? 4;
		this.softCapRatio = options.softCapRatio ?? 0.8;
	}

	shouldCompact(messages: readonly CoreMessage[], model?: ModelInfo, softCapTokens?: number): boolean {
		const est = estimateTokens(messages);
		if (typeof softCapTokens === "number" && softCapTokens > 0 && est >= softCapTokens) {
			return true;
		}
		if (!model || model.contextWindow <= 0) return false;
		return est >= Math.floor(model.contextWindow * this.softCapRatio);
	}

	async compact(input: CompactionInput): Promise<CompactionOutput> {
		const keepStart = findSafeKeepStart(input.messages, this.keepRecent);
		const older = keepStart > 0 ? input.messages.slice(0, keepStart) : input.messages;
		const kept = keepStart > 0 ? input.messages.slice(keepStart) : [];

		const prompt = [
			"Summarize the earlier conversation concisely for continuing the task.",
			"Preserve key decisions, file paths, constraints, errors, and unresolved items.",
			...(input.customInstructions?.trim() ? ["", `Additional instructions: ${input.customInstructions.trim()}`] : []),
			"",
			formatForSummary(older),
		].join("\n");

		let summary = "";
		for await (const chunk of input.transport.stream({
			model: input.model,
			systemPrompt: "You are a concise conversation compactor. Output plain summary text only.",
			messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
			tools: [],
			signal: input.signal,
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
		})) {
			if (chunk.type === "text_delta") {
				summary += chunk.delta;
			} else if (chunk.type === "done") {
				if (chunk.message.stopReason === "error" || chunk.message.stopReason === "aborted") {
					throw new Error(`Compaction failed (${chunk.message.stopReason}): ${chunk.message.errorMessage ?? ""}`);
				}
				if (!summary.trim()) {
					summary = chunk.message.content
						.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
						.map((b) => b.text)
						.join("\n");
				}
			}
		}

		const finalSummary = summary.trim() || "(empty summary)";
		return {
			summary: finalSummary,
			keptMessages: kept,
			keptCount: kept.length,
		};
	}
}

export function createCompactorPlugin(options?: DefaultCompactorOptions): PluginDef {
	return {
		id: "core-compactor",
		description: "Replaceable conversation context compactor service",
		provides: ["compactor"],
		apply(ctx) {
			ctx.provide("compactor", new DefaultCompactor(options));
		},
	};
}
