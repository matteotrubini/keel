import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	InMemoryCredentialStore,
	createModels,
	createProvider,
	isContextOverflow as piIsContextOverflow,
	validateToolArguments,
	type AssistantMessage,
	type Context as PiContext,
	type Credential,
	type JsonObject,
	type Message as PiMessage,
	type Model,
	type Models,
	type StopReason as PiStopReason,
	type TextContent,
	type ThinkingContent,
	type Tool as PiTool,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { PluginDef } from "../kernel/types.js";
import type {
	CoreAssistantMessage,
	CoreContentBlock,
	CoreMessage,
	ModelInfo,
	ModelRef,
	ModelTransport,
	StopReason,
	StreamChunk,
	StreamTurnRequest,
	TokenUsage,
	ToolSchema,
} from "./types.js";

function mapStopReason(reason: PiStopReason): StopReason {
	switch (reason) {
		case "toolUse":
			return "tool_use";
		case "length":
			return "length";
		case "aborted":
			return "aborted";
		case "error":
			return "error";
		default:
			return "stop";
	}
}

function mapUsage(msg: AssistantMessage): TokenUsage {
	return {
		input: msg.usage.input,
		output: msg.usage.output,
		cacheRead: msg.usage.cacheRead,
		cacheWrite: msg.usage.cacheWrite,
		totalTokens: msg.usage.totalTokens,
		costTotal: msg.usage.cost?.total,
	};
}

function toCoreAssistantMessage(msg: AssistantMessage): CoreAssistantMessage {
	const blocks: CoreContentBlock[] = [];
	for (const part of msg.content) {
		if (part.type === "text") {
			blocks.push({ type: "text", text: part.text });
		} else if (part.type === "thinking") {
			blocks.push({ type: "thinking", thinking: part.thinking });
		} else if (part.type === "toolCall") {
			blocks.push({
				type: "tool_call",
				callId: part.id,
				name: part.name,
				args: (part.arguments ?? {}) as Record<string, unknown>,
			});
		}
	}
	return {
		role: "assistant",
		content: blocks,
		stopReason: mapStopReason(msg.stopReason),
		...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
		usage: mapUsage(msg),
		timestamp: msg.timestamp,
	};
}

function toPiMessages(messages: readonly CoreMessage[], model: Model<string>): PiMessage[] {
	const out: PiMessage[] = [];
	for (const m of messages) {
		if (m.role === "user") {
			if (typeof m.content === "string") {
				out.push({ role: "user", content: m.content, timestamp: m.timestamp });
			} else {
				const parts: Array<TextContent | { type: "image"; data: string; mimeType: string }> = [];
				for (const block of m.content) {
					if (block.type === "text") parts.push({ type: "text", text: block.text });
					else if (block.type === "image") parts.push({ type: "image", data: block.data, mimeType: block.mimeType });
				}
				out.push({ role: "user", content: parts, timestamp: m.timestamp });
			}
		} else if (m.role === "assistant") {
			const parts: Array<TextContent | ThinkingContent | ToolCall> = [];
			for (const block of m.content) {
				if (block.type === "text") {
					parts.push({ type: "text", text: block.text });
				} else if (block.type === "thinking") {
					parts.push({ type: "thinking", thinking: block.thinking });
				} else if (block.type === "tool_call") {
					parts.push({ type: "toolCall", id: block.callId, name: block.name, arguments: block.args as JsonObject });
				}
			}
			const stopReason: PiStopReason = m.stopReason === "tool_use" ? "toolUse" : m.stopReason;
			out.push({
				role: "assistant",
				content: parts,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: m.usage?.input ?? 0,
					output: m.usage?.output ?? 0,
					cacheRead: m.usage?.cacheRead ?? 0,
					cacheWrite: m.usage?.cacheWrite ?? 0,
					totalTokens: m.usage?.totalTokens ?? 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: m.usage?.costTotal ?? 0 },
				},
				stopReason,
				...(m.errorMessage ? { errorMessage: m.errorMessage } : {}),
				timestamp: m.timestamp,
			});
		} else if (m.role === "tool_result") {
			const parts: Array<TextContent | { type: "image"; data: string; mimeType: string }> = [];
			for (const block of m.content) {
				if (block.type === "text") parts.push({ type: "text", text: block.text });
				else if (block.type === "image") parts.push({ type: "image", data: block.data, mimeType: block.mimeType });
			}
			out.push({
				role: "toolResult",
				toolCallId: m.callId,
				toolName: m.toolName,
				content: parts.length > 0 ? parts : [{ type: "text", text: "" }],
				isError: m.isError,
				timestamp: m.timestamp,
			});
		}
	}
	return out;
}

function toModelInfo(m: Model<string>): ModelInfo {
	return {
		provider: m.provider,
		id: m.id,
		name: m.name || m.id,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		reasoning: m.reasoning,
	};
}

export interface PiAiTransportOptions {
	/** 传入已装配好的 pi-ai `Models`（生产可由 auth/models-store 构造，测试可直接注 fauxProvider）。 */
	models?: Models;
	/** 可选 agentDir：未传 `models` 时自动挂载内置 providers 并从 `<agentDir>/auth.json` 读取 API Key。 */
	agentDir?: string;
}

function resolveCustomApiKey(rawKey: unknown, authKey?: string): string | undefined {
	if (typeof rawKey === "string" && rawKey.trim()) {
		const trimmed = rawKey.trim();
		const fromEnv = process.env[trimmed];
		if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
		return trimmed;
	}
	return authKey;
}

/**
 * 构建带内置 providers 与 `<agentDir>/models.json` 自定义 providers 的 pi-ai `Models` 实例
 * （同时从 `<agentDir>/auth.json` 载入凭据）。
 */
export async function createDefaultPiAiModels(agentDir?: string): Promise<Models> {
	const credentials = new InMemoryCredentialStore();
	const authKeys = new Map<string, string>();
	if (agentDir) {
		const authPath = join(agentDir, "auth.json");
		if (existsSync(authPath)) {
			try {
				const raw = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
				for (const [providerId, entry] of Object.entries(raw)) {
					if (!entry || typeof entry !== "object") continue;
					const rec = entry as Record<string, unknown>;
					if (rec.type === "api_key" && typeof rec.key === "string" && rec.key.trim()) {
						authKeys.set(providerId, rec.key.trim());
						await credentials.modify(providerId, async () => rec as unknown as Credential);
					}
				}
			} catch {
				// Ignore malformed auth.json; providers still fall back to env vars.
			}
		}
	}
	const models = createModels({ credentials });
	for (const provider of builtinProviders()) {
		models.setProvider(provider);
	}

	if (agentDir) {
		const modelsPath = join(agentDir, "models.json");
		if (existsSync(modelsPath)) {
			try {
				const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers?: Record<string, unknown> };
				const customProviders = raw?.providers && typeof raw.providers === "object" ? raw.providers : {};
				const apiImpls = {
					"openai-completions": openAICompletionsApi(),
					"openai-responses": openAIResponsesApi(),
					"anthropic-messages": anthropicMessagesApi(),
					"google-generative-ai": googleGenerativeAIApi(),
					"google-vertex": googleVertexApi(),
				};

				for (const [providerId, entry] of Object.entries(customProviders)) {
					if (!entry || typeof entry !== "object") continue;
					const cfg = entry as Record<string, unknown>;
					const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
					if (rawModels.length === 0) continue;

					const defaultApi = typeof cfg.api === "string" && cfg.api.trim() ? cfg.api.trim() : "openai-completions";
					const baseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim() ? cfg.baseUrl.trim() : undefined;
					const headers =
						cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
							? (cfg.headers as Record<string, string>)
							: undefined;
					const resolvedKey = resolveCustomApiKey(cfg.apiKey, authKeys.get(providerId));
					const existing = models.getProvider(providerId);

					const normalizedModels: Model<string>[] = [];
					const seenIds = new Set<string>();
					for (const item of rawModels) {
						if (!item || typeof item !== "object") continue;
						const m = item as Record<string, unknown>;
						const id = typeof m.id === "string" ? m.id.trim() : "";
						if (!id || seenIds.has(id)) continue;
						seenIds.add(id);
						const modelApi = typeof m.api === "string" && m.api.trim() ? m.api.trim() : defaultApi;
						const inputRaw = Array.isArray(m.input) ? m.input : ["text"];
						const input = inputRaw.filter((x): x is "text" | "image" => x === "text" || x === "image");
						const costRaw = m.cost && typeof m.cost === "object" ? (m.cost as Record<string, unknown>) : {};
						normalizedModels.push({
							id,
							name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : id,
							api: modelApi,
							provider: providerId,
							baseUrl: baseUrl ?? "",
							reasoning: Boolean(m.reasoning),
							input: input.length > 0 ? input : ["text"],
							cost: {
								input: typeof costRaw.input === "number" ? costRaw.input : 0,
								output: typeof costRaw.output === "number" ? costRaw.output : 0,
								cacheRead: typeof costRaw.cacheRead === "number" ? costRaw.cacheRead : 0,
								cacheWrite: typeof costRaw.cacheWrite === "number" ? costRaw.cacheWrite : 0,
							},
							contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : 128_000,
							maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : 8192,
						});
					}

					if (normalizedModels.length === 0) continue;

					const mergedModels = existing
						? [...existing.getModels().filter((m) => !seenIds.has(m.id)), ...normalizedModels]
						: normalizedModels;

					models.setProvider(
						createProvider({
							id: providerId,
							name: typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : providerId,
							...(baseUrl ? { baseUrl } : {}),
							...(headers ? { headers } : {}),
							auth: existing?.auth ?? {
								apiKey: {
									name: `${providerId} API key`,
									login: async () => ({ type: "api_key", key: resolvedKey ?? "" }),
									resolve: async () =>
										resolvedKey ? { auth: { apiKey: resolvedKey }, source: "models.json" } : undefined,
								},
							},
							models: mergedModels,
							api: apiImpls,
						}),
					);
				}
			} catch {
				// Ignore malformed models.json so built-in providers remain usable.
			}
		}
	}

	return models;
}

/**
 * 整个 `server/core/runtime-engine` 中唯一允许直接依赖 `@earendil-works/pi-ai` 的适配层。
 */
export class PiAiTransport implements ModelTransport {
	private models: Models | null;
	private readonly agentDir?: string;
	private initPromise: Promise<Models> | null = null;

	constructor(options: PiAiTransportOptions = {}) {
		this.models = options.models ?? null;
		this.agentDir = options.agentDir;
	}

	private async ensureModels(): Promise<Models> {
		if (this.models) return this.models;
		if (!this.initPromise) {
			this.initPromise = createDefaultPiAiModels(this.agentDir).then((m) => {
				this.models = m;
				return m;
			});
		}
		return this.initPromise;
	}

	async listModels(): Promise<readonly ModelInfo[]> {
		const models = await this.ensureModels();
		const available = await models.getAvailable();
		return available.map(toModelInfo);
	}

	getModelInfo(ref: ModelRef): ModelInfo | undefined {
		const found = this.models?.getModel(ref.provider, ref.id);
		return found ? toModelInfo(found) : undefined;
	}

	async *stream(req: StreamTurnRequest): AsyncIterable<StreamChunk> {
		const models = await this.ensureModels();
		const model = models.getModel(req.model.provider, req.model.id);
		if (!model) {
			yield {
				type: "done",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: `Model not found: ${req.model.provider}/${req.model.id}`,
					timestamp: Date.now(),
				},
			};
			return;
		}

		const piTools: PiTool[] = req.tools.map((t) => ({
			name: t.name,
			description: t.description,
			parameters: t.parameters,
		}));

		const context: PiContext = {
			...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
			messages: toPiMessages(req.messages, model),
			...(piTools.length > 0 ? { tools: piTools } : {}),
		};

		const reasoning = req.thinkingLevel && req.thinkingLevel !== "off" ? req.thinkingLevel : undefined;
		const eventStream = models.streamSimple(model, context, {
			signal: req.signal,
			...(reasoning ? { reasoning } : {}),
			// OpenCode 系 provider 要求 `x-opencode-session` 路由头（pi-ai 只在给了 sessionId 时才补），
			// 缺了会直接 400 MissingSessionID；pi 自己的会话一直带着，keel 以前没传。
			...(req.sessionId ? { sessionId: req.sessionId } : {}),
		});

		const callMeta = new Map<number, { id: string; name: string }>();

		for await (const ev of eventStream) {
			if (ev.type === "text_delta") {
				yield { type: "text_delta", delta: ev.delta };
			} else if (ev.type === "thinking_delta") {
				yield { type: "thinking_delta", delta: ev.delta };
			} else if (ev.type === "toolcall_start") {
				const block = ev.partial.content[ev.contentIndex];
				if (block && block.type === "toolCall") {
					callMeta.set(ev.contentIndex, { id: block.id, name: block.name });
				}
			} else if (ev.type === "toolcall_delta") {
				const meta = callMeta.get(ev.contentIndex);
				if (meta) {
					yield { type: "tool_call_delta", callId: meta.id, name: meta.name, delta: ev.delta };
				}
			} else if (ev.type === "toolcall_end") {
				yield {
					type: "tool_call_done",
					callId: ev.toolCall.id,
					name: ev.toolCall.name,
					args: (ev.toolCall.arguments ?? {}) as Record<string, unknown>,
				};
			} else if (ev.type === "done") {
				yield { type: "done", message: toCoreAssistantMessage(ev.message) };
			} else if (ev.type === "error") {
				yield { type: "done", message: toCoreAssistantMessage(ev.error) };
			}
		}
	}

	validateToolArgs(tool: ToolSchema, callId: string, args: Record<string, unknown>): Record<string, unknown> {
		const validated = validateToolArguments(
			{ name: tool.name, description: tool.description, parameters: tool.parameters },
			{ type: "toolCall", id: callId, name: tool.name, arguments: args as JsonObject },
		);
		return (validated ?? {}) as Record<string, unknown>;
	}

	isContextOverflow(message: CoreAssistantMessage, modelRef?: ModelRef): boolean {
		const model = modelRef ? this.models?.getModel(modelRef.provider, modelRef.id) : undefined;
		const synthetic: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model?.api ?? "unknown",
			provider: model?.provider ?? "unknown",
			model: model?.id ?? "unknown",
			usage: {
				input: message.usage?.input ?? 0,
				output: message.usage?.output ?? 0,
				cacheRead: message.usage?.cacheRead ?? 0,
				cacheWrite: message.usage?.cacheWrite ?? 0,
				totalTokens: message.usage?.totalTokens ?? 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: message.usage?.costTotal ?? 0 },
			},
			stopReason: message.stopReason === "tool_use" ? "toolUse" : message.stopReason,
			...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
			timestamp: message.timestamp,
		};
		return piIsContextOverflow(synthetic, model?.contextWindow);
	}
}

export function createPiAiTransportPlugin(options: PiAiTransportOptions = {}): PluginDef {
	return {
		id: "transport-pi-ai",
		description: "ModelTransport backed by @earendil-works/pi-ai",
		provides: ["transport"],
		apply(ctx) {
			ctx.provide("transport", new PiAiTransport(options));
		},
	};
}
