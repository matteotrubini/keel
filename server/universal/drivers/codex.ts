import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type AgentTurnUsage,
	type DriverModelInfo,
} from "../driver-base.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import type { PromptAttachment, UiQuestion } from "../../protocol.js";
import type { QuestionResult } from "../../pending-question.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { decodeInlineImage, describeCliAttachment } from "../universal-attachments.js";
import { CodexAppServer, type CodexServerRequest } from "./codex-app-server.js";
import { collectEnabledMcpServers, toCodexMcpOverrides, withInternalMcpServer } from "../engine-mcp.js";
import {
	isModelProtocolSupportedByEngine,
	isProtocolSupportedByEngine,
	listCustomModelsFromConfig,
	readModelsJson,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";

export interface CodexDriverOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

export async function probeCodex(
	executablePath?: string,
	refresh = false,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("codex", executablePath, refresh);
	return result.available && result.version
		? { ...result, version: result.version.replace(/^codex(?:-cli)?\s+/i, "") }
		: result;
}

function mcpResultText(item: any): string | undefined {
	if (!["mcpToolCall", "mcp_tool_call"].includes(item?.type) || !Array.isArray(item.result?.content)) return undefined;
	const text = item.result.content
		.map((part: any) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
	return text || undefined;
}

function codexQuestions(raw: unknown): UiQuestion[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((value, index) => {
		const question = value && typeof value === "object" ? (value as Record<string, any>) : {};
		const options = Array.isArray(question.options)
			? question.options.map((option: any) => ({
					label: String(option?.label ?? ""),
					...(typeof option?.description === "string" ? { description: option.description } : {}),
				}))
			: undefined;
		return {
			id: typeof question.id === "string" && question.id ? question.id : `codex-question-${index}`,
			question: typeof question.question === "string" ? question.question : "",
			...(typeof question.header === "string" ? { header: question.header } : {}),
			...(options ? { options } : {}),
		};
	});
}

function codexQuestionAnswers(questions: UiQuestion[], result: QuestionResult): Record<string, { answers: string[] }> {
	if (result === null || (typeof result === "object" && !Array.isArray(result))) return {};
	const answers: Record<string, { answers: string[] }> = {};
	for (const question of questions) {
		const answer = result.find((entry) => entry.id === question.id);
		if (!answer) continue;
		const selected = answer.selected.filter((label) => typeof label === "string");
		if (answer.custom?.trim()) selected.push(`user_note: ${answer.custom.trim()}`);
		answers[question.id] = { answers: selected };
	}
	return answers;
}

interface ActiveRun {
	server: CodexAppServer;
	threadId: string;
	turnId: string;
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
}

interface CodexModelsCacheEntry {
	mtimeMs: number;
	size: number;
	models: DiscoveredCliModel[];
}

const codexModelsCache = new Map<string, CodexModelsCacheEntry>();
const DEFAULT_CODEX_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];

function normalizeEffortList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const levels: string[] = [];
	for (const item of raw) {
		if (typeof item === "string" && item.trim()) {
			levels.push(item.trim());
		} else if (item && typeof item === "object") {
			const rec = item as Record<string, unknown>;
			const effort = rec.effort ?? rec.reasoningEffort ?? rec.level ?? rec.id;
			if (typeof effort === "string" && effort.trim()) {
				levels.push(effort.trim());
			}
		}
	}
	return levels.length > 0 ? Array.from(new Set(levels)) : undefined;
}

export function parseCodexModelsCache(rawText: string): DiscoveredCliModel[] {
	const cache = JSON.parse(rawText) as {
		models?: Array<Record<string, unknown>>;
	};
	const models: DiscoveredCliModel[] = [];
	const seen = new Set<string>(["default"]);
	for (const model of cache.models ?? []) {
		const slug = typeof model.slug === "string" ? model.slug : typeof model.id === "string" ? model.id : "";
		if (!slug || seen.has(slug)) continue;
		seen.add(slug);
		const displayName =
			typeof model.display_name === "string" && model.display_name
				? model.display_name
				: typeof model.displayName === "string" && model.displayName
					? model.displayName
					: slug;
		const supportedThinkingLevels = normalizeEffortList(
			model.supported_reasoning_levels ?? model.supportedReasoningEfforts ?? model.reasoning_efforts,
		);
		const defaultThinkingLevelRaw =
			model.default_reasoning_level ?? model.defaultReasoningEffort ?? model.default_reasoning_effort;
		const defaultThinkingLevel =
			typeof defaultThinkingLevelRaw === "string" && defaultThinkingLevelRaw.trim()
				? defaultThinkingLevelRaw.trim()
				: undefined;
		const rawInput = model.input_modalities ?? model.inputModalities ?? model.input;
		const input = Array.isArray(rawInput)
			? rawInput.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			: undefined;
		const rawCtx = model.context_window ?? model.contextWindow ?? model.context_length ?? model.max_context_tokens;
		const contextWindow = typeof rawCtx === "number" && rawCtx > 0 ? rawCtx : undefined;
		const reasoning =
			supportedThinkingLevels !== undefined ? supportedThinkingLevels.some((l) => l !== "off") : undefined;
		models.push({
			id: slug,
			name: displayName,
			provider: "codex",
			...(reasoning !== undefined ? { reasoning } : {}),
			...(input ? { input, vision: input.includes("image") } : {}),
			...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
			...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
			...(contextWindow
				? { contextWindow, contextWindowSource: "discovered" as const }
				: { contextWindowSource: "unknown" as const }),
			discoverySource: "discovered",
		});
	}
	return models;
}

function readCodexModelsCache(cachePath: string): { models: DiscoveredCliModel[]; error?: string } {
	let mtimeMs: number;
	let size: number;
	try {
		const st = statSync(cachePath);
		mtimeMs = st.mtimeMs;
		size = st.size;
	} catch (err) {
		codexModelsCache.delete(cachePath);
		return { models: [], error: err instanceof Error ? err.message : String(err) };
	}

	const cached = codexModelsCache.get(cachePath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
		return { models: cached.models };
	}

	try {
		const models = parseCodexModelsCache(readFileSync(cachePath, "utf8"));
		codexModelsCache.set(cachePath, { mtimeMs, size, models });
		return { models };
	} catch (err) {
		codexModelsCache.delete(cachePath);
		return { models: [], error: err instanceof Error ? err.message : String(err) };
	}
}

export class CodexDriver extends BaseAgentDriver {
	readonly id = "codex";
	readonly name = "Codex";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		mcpTransport: "http",
	};
	private sessionId = "";
	private model = "default";
	private effort = "medium";
	private active?: ActiveRun;
	private disposed = false;
	private systemPromptAppendix = "";
	private internalMcp: import("../driver-base.js").InternalMcpEndpoint | null = null;
	private discoveredModelsMap = new Map<string, DiscoveredCliModel>();
	private discoveryStore?: CliModelDiscoveryStore;
	constructor(
		cwd: string,
		private readonly options: CodexDriverOptions = {},
	) {
		super(cwd);
		const storeDir = options.dataDir || options.agentDir;
		if (storeDir) this.discoveryStore = new CliModelDiscoveryStore(storeDir);
	}

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}
	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}
	getActiveSessionId(): string {
		return this.sessionId;
	}
	async setModel(modelId: string): Promise<void> {
		this.model = modelId.startsWith("codex/") ? modelId.slice("codex/".length) : modelId;
		const supported = this.getSupportedThinkingLevels(this.model);
		if (supported.length > 0 && !supported.includes(this.effort)) {
			this.effort = this.getDefaultThinkingLevel(this.model);
		}
	}
	setThinkingLevel(level: string): void {
		const supported = this.getSupportedThinkingLevels(this.model);
		this.effort = supported.includes(level) ? level : this.getDefaultThinkingLevel(this.model);
	}
	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}
	override setInternalMcp(endpoint: import("../driver-base.js").InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}
	getDefaultThinkingLevel(modelId?: string): string {
		const bare = (modelId ?? this.model).replace(/^codex\//, "");
		const meta = this.discoveredModelsMap.get(bare);
		if (meta?.defaultThinkingLevel) return meta.defaultThinkingLevel;
		const supported = this.getSupportedThinkingLevels(bare);
		if (supported.includes("medium")) return "medium";
		return supported[0] ?? "medium";
	}
	getSupportedThinkingLevels(modelId?: string): string[] {
		const bare = (modelId ?? this.model).replace(/^codex\//, "");
		const meta = this.discoveredModelsMap.get(bare);
		if (meta?.supportedThinkingLevels && meta.supportedThinkingLevels.length > 0) {
			return [...meta.supportedThinkingLevels];
		}
		return [...DEFAULT_CODEX_THINKING_LEVELS];
	}
	getDiscoveryState() {
		return this.discoveryStore?.getState("codex");
	}
	async listModels(): Promise<DriverModelInfo[]> {
		const rows: DriverModelInfo[] = [
			{
				id: "default",
				name: "Codex config default",
				provider: "codex",
				supportedThinkingLevels: [...DEFAULT_CODEX_THINKING_LEVELS],
				defaultThinkingLevel: "medium",
				contextWindowSource: "unknown",
				discoverySource: "builtin",
			},
		];
		const cachePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
		const parsed = readCodexModelsCache(cachePath);
		let discovered: DiscoveredCliModel[] = parsed.models;
		if (discovered.length > 0 && this.discoveryStore) {
			discovered = this.discoveryStore.recordSuccess("codex", discovered).models;
		} else if (discovered.length === 0 && this.discoveryStore) {
			const fallbackState = parsed.error
				? this.discoveryStore.recordFailure("codex", parsed.error)
				: this.discoveryStore.getState("codex");
			discovered = fallbackState.models;
		}
		this.discoveredModelsMap.clear();
		for (const model of discovered) {
			this.discoveredModelsMap.set(model.id, model);
			rows.push({
				id: model.id,
				name: model.name,
				provider: model.provider ?? "codex",
				...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
				...(model.vision !== undefined ? { vision: model.vision } : {}),
				...(model.input ? { input: model.input } : {}),
				...(model.supportedThinkingLevels ? { supportedThinkingLevels: model.supportedThinkingLevels } : {}),
				...(model.defaultThinkingLevel ? { defaultThinkingLevel: model.defaultThinkingLevel } : {}),
				...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
				...(model.contextWindowSource ? { contextWindowSource: model.contextWindowSource } : {}),
				...(model.discoverySource ? { discoverySource: model.discoverySource } : {}),
			});
		}
		if (this.options.agentDir) {
			const custom = listCustomModelsFromConfig(this.options.agentDir, (entry) =>
				isModelProtocolSupportedByEngine("codex", entry, entry.baseUrl),
			);
			for (const c of custom) {
				const id = `${c.providerId}/${c.modelId}`;
				if (!rows.some((row) => row.id === id)) {
					rows.push({
						id,
						name: c.name,
						provider: c.providerId,
						discoverySource: "override",
					});
				}
			}
		}
		return rows;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error("Codex driver disposed");
		if (this.active) throw new Error("Codex is already running");
		const cwd = this.cwd;
		let imageDir: string | undefined;
		const imagePaths: string[] = [];
		let input = !this.sessionId && this.systemPromptAppendix ? `${this.systemPromptAppendix}\n\n${prompt}` : prompt;
		try {
			for (const att of attachments ?? []) {
				if (att.imageData && !att.fileData && !att.uploadPath) {
					const image = decodeInlineImage(att);
					if (!image) throw new Error("Unsupported Codex image format");
					if (image.data.length > 28 * 1024 * 1024) throw new Error("Codex image exceeds size limit");
					imageDir ??= mkdtempSync(join(tmpdir(), "pi-codex-images-"));
					const path = join(imageDir, `${imagePaths.length}.${image.mimeType.split("/")[1]}`);
					writeFileSync(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
					imagePaths.push(path);
					continue;
				}
				const note = describeCliAttachment(att);
				if (note) input += `\n${note}`;
			}
			const mcp = toCodexMcpOverrides(
				withInternalMcpServer(
					collectEnabledMcpServers({ cwd, agentDir: this.options.agentDir, dataDir: this.options.dataDir }),
					this.internalMcp,
				),
			);
			const launch = resolveEngineCliLaunch("codex", { executablePath: this.options.executablePath, cwd });
			const customEnv: Record<string, string> = { ...mcp.env };
			const customConfigArgs: string[] = [];
			let targetProvider: string | undefined;
			let targetModel = this.model;
			if (this.model !== "default" && this.model.includes("/")) {
				const slash = this.model.indexOf("/");
				const providerId = this.model.slice(0, slash);
				targetModel = this.model.slice(slash + 1);
				targetProvider = providerId.replace(/[^a-zA-Z0-9_-]/g, "_") || "custom";
				const cred = this.options.agentDir
					? resolveProviderCredential(this.options.agentDir, providerId)
					: { providerId };
				const providerRow = this.options.agentDir
					? readModelsJson(this.options.agentDir).providers[providerId]
					: undefined;
				const api = typeof providerRow?.api === "string" ? providerRow.api : undefined;
				const protocol = resolveModelProtocol(api, providerId, targetModel);
				if (!isProtocolSupportedByEngine("codex", api, providerId, targetModel)) {
					throw new Error(
						`Codex CLI only supports openai-responses models (${this.model} uses ${protocol}). Switch to an openai-responses model or "default".`,
					);
				}
				const providerKey = targetProvider;
				customConfigArgs.push(
					"-c",
					`model_provider=${JSON.stringify(providerKey)}`,
					"-c",
					`model_providers.${providerKey}.name=${JSON.stringify(providerId)}`,
					"-c",
					`model_providers.${providerKey}.wire_api="responses"`,
				);
				if (cred.baseUrl) {
					customConfigArgs.push("-c", `model_providers.${providerKey}.base_url=${JSON.stringify(cred.baseUrl)}`);
				}
				if (cred.apiKey) {
					customConfigArgs.push("-c", `model_providers.${providerKey}.env_key="PI_CODEX_API_KEY"`);
					customEnv.PI_CODEX_API_KEY = cred.apiKey;
				}
			}
			const args = [
				...launch.args,
				"app-server",
				"--stdio",
				"-c",
				"features.default_mode_request_user_input=true",
				"-c",
				`model_reasoning_effort=${JSON.stringify(this.effort)}`,
				...customConfigArgs,
				...mcp.args,
			];
			const spawned = spawnChildPiped({
				cmd: launch.file,
				args,
				cwd,
				env: customEnv,
			});
			let finish!: () => void;
			const run: ActiveRun = {
				server: undefined as unknown as CodexAppServer,
				threadId: this.sessionId,
				turnId: "",
				cancelled: false,
				done: new Promise<void>((resolve) => {
					finish = resolve;
				}),
			};
			this.active = run;
			let settled = false;
			let usage: AgentTurnUsage | undefined;
			const streamedText = new Map<string, string>();
			const streamedThinkingSummary = new Map<string, string>();
			const streamedThinkingContent = new Map<string, string>();
			const tools = new Set<string>();
			const endedTools = new Set<string>();
			const noteSession = (sessionId: unknown) => {
				if (typeof sessionId !== "string" || !sessionId || this.sessionId === sessionId) return;
				this.sessionId = sessionId;
				run.threadId = sessionId;
				sink.onSessionStarted?.(sessionId);
			};
			const emitItemText = (item: Record<string, any>, completed: boolean) => {
				if (!completed) return;
				const id = String(item.id ?? "");
				if (item.type === "agentMessage" || item.type === "agent_message") {
					const text = typeof item.text === "string" ? item.text : "";
					const previous = streamedText.get(id) ?? "";
					const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
					streamedText.set(id, previous + delta);
					if (delta) sink.onTextDelta(delta);
				} else if (item.type === "reasoning") {
					for (const [field, streamed] of [
						["summary", streamedThinkingSummary],
						["content", streamedThinkingContent],
					] as const) {
						const text = (Array.isArray(item[field]) ? item[field] : []).join("\n");
						const previous = streamed.get(id) ?? "";
						const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
						streamed.set(id, previous + delta);
						if (delta) sink.onThinkingDelta(delta);
					}
				}
			};
			const endTool = (id: string, result: { output?: string; error?: string }) => {
				if (endedTools.has(id)) return;
				endedTools.add(id);
				sink.onToolEnd(id, result);
			};
			const handleItem = (item: Record<string, any>, completed: boolean) => {
				emitItemText(item, completed);
				const id = String(item.id ?? "");
				const type = String(item.type ?? "");
				const toolType = type.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
				if (
					![
						"commandExecution",
						"fileChange",
						"mcpToolCall",
						"webSearch",
						"todoList",
						"dynamicToolCall",
						"collabAgentToolCall",
					].includes(toolType)
				)
					return;
				if (!tools.has(id)) {
					tools.add(id);
					sink.onToolStart(id, type, toolType === "commandExecution" ? { command: item.command } : { ...item });
				}
				if (completed) {
					const error = item.error?.message ?? (typeof item.error === "string" ? item.error : undefined);
					endTool(id, {
						output: item.aggregatedOutput ?? item.aggregated_output ?? mcpResultText(item) ?? JSON.stringify(item),
						...(item.status === "failed" ||
						item.success === false ||
						error ||
						(typeof item.exitCode === "number" && item.exitCode !== 0) ||
						(typeof item.exit_code === "number" && item.exit_code !== 0)
							? { error: error ?? `Codex ${type} failed (${item.exitCode ?? item.exit_code ?? item.status})` }
							: {}),
					});
				}
			};
			const finishTurn = (error?: Error) => {
				if (settled) return;
				settled = true;
				if (this.active === run) this.active = undefined;
				if (run.cancelled) finish();
				else if (error) sink.onError(error);
				else sink.onTurnComplete(usage ? { usage } : undefined);
				finish();
			};
			const handleRequest = async (request: CodexServerRequest): Promise<unknown> => {
				if (request.method !== "item/tool/requestUserInput")
					throw new Error(`Unsupported Codex server request: ${request.method}`);
				const params = request.params;
				if (!run.turnId && typeof params.turnId === "string") run.turnId = params.turnId;
				if (!run.threadId && typeof params.threadId === "string") run.threadId = params.threadId;
				const questions = codexQuestions(params.questions);
				const itemId =
					typeof params.itemId === "string" && params.itemId ? params.itemId : `request-user-input-${request.id}`;
				if (!tools.has(itemId)) {
					tools.add(itemId);
					sink.onToolStart(itemId, "request_user_input", { questions: params.questions ?? [] });
				}
				const controller = run.server.createQuestionController();
				let result: QuestionResult = null;
				if (typeof sink.onAskUserQuestions === "function" && questions.length > 0 && !controller.signal.aborted) {
					result = await new Promise<QuestionResult>((resolve) => {
						const done = (value: QuestionResult) => {
							controller.signal.removeEventListener("abort", abort);
							resolve(value);
						};
						const abort = () => done(null);
						controller.signal.addEventListener("abort", abort, { once: true });
						void sink.onAskUserQuestions!(questions, controller.signal).then(done, () => done(null));
					});
				}
				const answers = codexQuestionAnswers(questions, result);
				run.server.finishQuestionController(controller);
				endTool(itemId, { output: JSON.stringify({ answers }) });
				return { answers };
			};
			const server = new CodexAppServer(
				spawned.child,
				spawned,
				({ method, params }) => {
					if (run.cancelled || settled) return;
					if (method === "thread/started") noteSession(params.thread?.id);
					else if (method === "turn/started") {
						run.turnId = String(params.turn?.id ?? "");
					} else if (method === "thread/tokenUsage/updated") {
						if (params.turnId && run.turnId && params.turnId !== run.turnId) return;
						const tokenUsage = params.tokenUsage;
						const last = tokenUsage?.last ?? {};
						usage = {
							inputTokens: Math.max(0, (last.inputTokens ?? 0) - (last.cachedInputTokens ?? 0)),
							cacheReadTokens: last.cachedInputTokens ?? 0,
							outputTokens: last.outputTokens ?? 0,
							...(last.cacheWriteInputTokens ? { cacheWriteTokens: last.cacheWriteInputTokens } : {}),
							...(typeof tokenUsage?.total?.totalTokens === "number"
								? { contextTokens: tokenUsage.total.totalTokens }
								: {}),
							...(typeof tokenUsage?.modelContextWindow === "number"
								? { contextWindow: tokenUsage.modelContextWindow }
								: {}),
						};
					} else if (method === "turn/completed") {
						const turn = params.turn ?? {};
						if (turn.status === "failed") finishTurn(new Error(turn.error?.message ?? "Codex turn failed"));
						else if (turn.status === "interrupted") finishTurn(new Error("Codex turn interrupted"));
						else if (turn.status === "completed") finishTurn();
					} else if (method === "error" && params.willRetry !== true) {
						finishTurn(new Error(params.error?.message ?? "Codex error"));
					} else if (method === "item/started" || method === "item/completed") {
						if (params.item) handleItem(params.item, method === "item/completed");
					} else if (method === "item/agentMessage/delta") {
						const id = String(params.itemId ?? "");
						const delta = typeof params.delta === "string" ? params.delta : "";
						streamedText.set(id, (streamedText.get(id) ?? "") + delta);
						if (delta) sink.onTextDelta(delta);
					} else if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
						const id = String(params.itemId ?? "");
						const delta = typeof params.delta === "string" ? params.delta : "";
						const streamed =
							method === "item/reasoning/summaryTextDelta" ? streamedThinkingSummary : streamedThinkingContent;
						streamed.set(id, (streamed.get(id) ?? "") + delta);
						if (delta) sink.onThinkingDelta(delta);
					} else if (method?.endsWith("/outputDelta") && typeof params.itemId === "string") {
						const delta = typeof params.delta === "string" ? params.delta : "";
						if (delta) sink.onToolUpdate?.(params.itemId, delta);
					}
				},
				handleRequest,
			);
			run.server = server;
			try {
				await server.initialize();
				const sandbox = {
					type: "workspaceWrite",
					writableRoots: [cwd],
					networkAccess: true,
					excludeTmpdirEnvVar: false,
					excludeSlashTmp: false,
				};
				const threadParams = {
					...(targetModel !== "default" ? { model: targetModel } : {}),
					...(targetProvider ? { modelProvider: targetProvider } : {}),
					cwd,
					approvalPolicy: "never",
					sandbox: "workspace-write",
				};
				const threadResult = this.sessionId
					? await server.request("thread/resume", { ...threadParams, threadId: this.sessionId })
					: await server.request("thread/start", threadParams);
				run.threadId = String(threadResult.thread?.id ?? run.threadId);
				noteSession(run.threadId);
				const turnInput: Array<Record<string, unknown>> = [
					{ type: "text", text: input, text_elements: [] },
					...imagePaths.map((path) => ({ type: "localImage", path })),
				];
				const turnResult = await server.request("turn/start", {
					threadId: run.threadId,
					input: turnInput,
					approvalPolicy: "never",
					sandboxPolicy: sandbox,
					effort: this.effort,
				});
				run.turnId = String(turnResult.turn?.id ?? "");
				await Promise.race([
					run.done,
					server.closedPromise.then(() => {
						if (!settled) finishTurn(server.closeError);
					}),
				]);
			} catch (error) {
				finishTurn(error instanceof Error ? error : new Error(String(error)));
			} finally {
				await this.stopRun(run);
			}
		} finally {
			if (imageDir) rmSync(imageDir, { recursive: true, force: true });
		}
	}

	private stopRun(run: ActiveRun): Promise<void> {
		if (run.stopped) return run.stopped;
		run.stopped = (async () => {
			if (run.cancelled) {
				await run.server.settleQuestions();
				if (run.threadId && run.turnId) await run.server.interrupt(run.threadId, run.turnId);
			}
			await run.server.stop();
			await run.done;
		})();
		return run.stopped;
	}
	async abort(): Promise<void> {
		if (!this.active) return;
		const run = this.active;
		run.cancelled = true;
		await this.stopRun(run);
	}
	async dispose(): Promise<void> {
		this.disposed = true;
		await this.abort();
	}
}
