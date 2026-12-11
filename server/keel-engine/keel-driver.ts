import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	AgentSession,
	PluginHost,
	Transcript,
	TranscriptLeaseRegistry,
	createApprovalPlugin,
	createAskUserPlugin,
	createCodemodePlugin,
	createDefaultKeelPlugins,
	createHostToolSource,
	createSubagentPlugin,
	createToolSearchPlugin,
	discoverPromptContextFiles,
	discoverSkillSummaries,
	textResult,
	type ApprovalDecision,
	type CoreContentBlock,
	type HostToolEntry,
	type HostToolSource,
	type ModelRef,
	type ModelTransport,
	type PluginDef,
	type ThinkingLevel,
	type ToolExposure,
	type TurnEvent,
} from "../../keel-engine/src/index.js";
import {
	BUILTIN_SOUL,
	DEFAULT_PROMPT_DISABLED,
	DEFAULT_PROMPT_TEMPLATE,
	buildToolsSchemaText,
	renderPromptTemplate,
	resolveSectionTexts,
} from "../prompt-composer.js";
import type { PromptAttachment, SlashCommandInfo, UiQuestion } from "../protocol.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type AgentSubagentSink,
	type DriverModelInfo,
} from "../universal/driver-base.js";

const sharedLeases = new TranscriptLeaseRegistry();

/** 宿主外部工具的结构化窄口（零依赖旧 pi 引擎的 `packages/keel/`）。 */
export interface KeelExternalTool {
	readonly pluginId?: string;
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	readonly promptGuidelines?: readonly string[];
	readonly parameters?: Record<string, unknown>;
	readonly namespace?: { readonly name: string };
	readonly exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
}

export interface KeelRuntimeSettings {
	readonly disabledAgentTools?: readonly string[];
	readonly disabledPluginTools?: readonly string[];
	readonly disabledSkills?: readonly string[];
	readonly toolLazyLoading?: boolean;
	readonly toolOnDemandTools?: readonly string[];
	readonly codemodeMode?: "on" | "only";
	readonly softCapTokens?: number;
	readonly autoCompactionInstructions?: string;
	readonly promptMode?: "replace" | "append";
	readonly customSystemPrompt?: string;
	readonly promptTemplate?: string;
	readonly promptOverrides?: Record<string, string>;
	readonly promptDisabled?: readonly string[];
	readonly toolApprovalEnabled?: boolean;
}

export interface KeelDriverOptions {
	readonly dataDir?: string;
	readonly agentDir?: string;
	/** 测试可注入假 ModelTransport，生产默认走 PiAiTransport(agentDir)。 */
	readonly transport?: ModelTransport;
	/** 宿主侧动态提供的插件工具与 MCP 工具（`svc.pluginToolsProvider(cwd)`）。 */
	readonly getExternalTools?: (cwd: string) => readonly KeelExternalTool[];
	/** 宿主侧实时设置快照（工具管理 / 上下文软上限 / 系统提示词 / 审批开关）。 */
	readonly getSettings?: () => KeelRuntimeSettings | undefined;
	/** 向后兼容的快捷禁用名单（若提供 `getSettings`，以两者并集为准）。 */
	readonly getDisabledTools?: () => readonly string[];
}

function parseModelId(raw: string): ModelRef | null {
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return null;
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

function mapExternalExposure(exp?: KeelExternalTool["exposure"]): ToolExposure {
	if (exp === "direct" || exp === "model-only") return "direct";
	if (exp === "deferred" || exp === "codemode" || exp === "hidden") return exp;
	return "codemode";
}

/** 插件 / 项目 MCP 工具 → 宿主工具源条目（行为与旧手写桥一致：内容块拍平成文本）。 */
function externalToolEntry(ext: KeelExternalTool): HostToolEntry {
	// 旧逻辑的两个分支只在「默认值」上不同：MCP 命名空间下的工具默认进 codemode，其余直接声明。
	const absentExposure: ToolExposure = ext.namespace?.name?.startsWith("mcp__") ? "codemode" : "direct";
	return {
		name: ext.name,
		description: ext.description || ext.label || ext.name,
		parameters: ext.parameters ?? { type: "object", properties: {} },
		namespace: ext.namespace?.name ?? (ext.pluginId ? `plugin__${ext.pluginId}` : "host"),
		exposure: ext.exposure ? mapExternalExposure(ext.exposure) : absentExposure,
		...(ext.promptGuidelines?.length ? { promptGuideline: ext.promptGuidelines.join(" ") } : {}),
		async run(args, execCtx) {
			try {
				const raw = await ext.execute(execCtx.callId, args, execCtx.signal);
				if (typeof raw === "string") return textResult(raw);
				if (raw && typeof raw === "object" && "content" in raw) {
					const content = (raw as { content?: unknown }).content;
					if (Array.isArray(content)) {
						const text = content
							.map((c) =>
								c && typeof c === "object" && "text" in c && typeof (c as { text?: unknown }).text === "string"
									? (c as { text: string }).text
									: "",
							)
							.filter(Boolean)
							.join("\n");
						return textResult(text || JSON.stringify(raw), Boolean((raw as { isError?: boolean }).isError));
					}
				}
				return textResult(JSON.stringify(raw ?? "ok"));
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textResult(`External tool "${ext.name}" failed: ${msg}`, true);
			}
		},
	};
}

/** 宿主内置工具（经进程内 ToolSource 下发）→ 宿主工具源条目。 */
function internalToolEntry(tool: InternalMcpToolDef): HostToolEntry {
	return {
		name: tool.name,
		description: tool.description || tool.name,
		parameters: tool.inputSchema,
		// 与内部 MCP 通道同形：宿主内置工具在模型眼里就是 `host` 命名空间下的原生工具。
		namespace: "host",
		async run(args, execCtx) {
			const res = await tool.execute(args, execCtx.signal);
			return textResult(res.error ?? res.output ?? "", Boolean(res.error));
		},
	};
}

function buildUserContent(
	prompt: string,
	attachments?: readonly PromptAttachment[],
): string | readonly CoreContentBlock[] {
	if (!attachments || attachments.length === 0) return prompt;

	const blocks: CoreContentBlock[] = [];
	const textParts: string[] = [];
	if (prompt.trim()) textParts.push(prompt);

	for (const att of attachments) {
		if (att.imageData && att.mimeType?.startsWith("image/")) {
			const cleanBase64 = att.imageData.replace(/^data:[^;]+;base64,/, "");
			blocks.push({ type: "image", data: cleanBase64, mimeType: att.mimeType });
			continue;
		}
		if (att.quote?.text) {
			textParts.push(`[Quoted ${att.quote.role} message]\n${att.quote.text}`);
			continue;
		}
		if (att.fileData) {
			textParts.push(`[Attachment: ${att.name ?? att.path}]\n${att.fileData}`);
			continue;
		}
		if (att.path) {
			const range = att.lines ? ` (lines ${att.lines.start}-${att.lines.end})` : "";
			textParts.push(`[Referenced file: ${att.path}${range}]`);
		}
	}

	const combinedText = textParts.join("\n\n");
	if (blocks.length === 0) return combinedText || prompt;
	return [{ type: "text", text: combinedText || "(image attachment)" }, ...blocks];
}

const DEFAULT_TOOL_DESCRIPTIONS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "read", description: "Read UTF-8 text content of a file." },
	{ name: "write", description: "Create or overwrite a UTF-8 file." },
	{ name: "edit", description: "Replace an exact substring in a file." },
	{ name: "ls", description: "List directory entries." },
	{ name: "grep", description: "Search file contents by regex or substring." },
	{ name: "find", description: "Find files by glob pattern or substring." },
	{ name: "bash", description: "Execute a shell command in the workspace." },
	{ name: "tool_search", description: "Search and activate deferred tools." },
	{ name: "codemode", description: "Execute async JS in a QuickJS WASM sandbox." },
	{ name: "spawn_subagent", description: "Delegate a focused subtask to an isolated subagent." },
	{ name: "ask_user_question", description: "Ask the user structured questions." },
];

/**
 * 独立 `keel` 引擎的进程内驱动（基于 `keel-engine/`，零依赖 `pi-coding-agent` 与 `packages/keel/`）。
 * 完整支持：7 件套编码工具、多模态附件、WebUI 审批弹窗、原生问卷、树形分叉、`/compact`、
 * QuickJS `codemode`、宿主 `mcp.json`/插件工具、原生子代理、上下文软上限与全套原生设置联动。
 */
export class KeelAgentDriver extends BaseAgentDriver {
	readonly id = "keel";
	readonly name = "Keel";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: true,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		mcpTransport: "none",
	};
	// 审批回执里的 `editedArgs` 由内核 approval 插件套到工具调用参数上。
	readonly supportsApprovalEdit = true;

	private readonly options: KeelDriverOptions;
	private readonly pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();
	private readonly subagentSinks = new Map<string, AgentSubagentSink>();
	private activeSink: AgentEventSink | null = null;
	private host: PluginHost | null = null;
	private session: AgentSession | null = null;
	private modelRef: ModelRef | null = null;
	private thinkingLevel: ThinkingLevel | undefined;
	private systemAppendix = "";
	private appendixCleanup: (() => void) | null = null;
	private liveSettingsOverride: KeelRuntimeSettings | null = null;
	/** 宿主经进程内 ToolSource 下发的内置工具（每轮由 `UniversalSession` 投递，`null` = 未开桥接）。 */
	private internalHostTools: readonly InternalMcpToolDef[] = [];
	private hostToolSource: HostToolSource | null = null;

	constructor(cwd: string, options: KeelDriverOptions = {}) {
		super(cwd);
		this.options = options;
	}

	override setCwd(cwd: string): void {
		if (cwd === this.cwd) return;
		super.setCwd(cwd);
		// 工作区切换后释放旧 PluginHost，下一轮自动按新 cwd 重建执行载体、项目上下文与 MCP 工具。
		const prevHost = this.host;
		this.host = null;
		this.hostToolSource = null;
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		if (prevHost) {
			void prevHost.dispose().catch(() => {});
		}
	}

	/**
	 * 宿主内置工具通道（进程内 `ToolSource`）：keel 不跑 MCP，宿主工具直接装进自己的 ToolRegistry。
	 * 清单已在宿主侧按工具桥配置筛过，这里只管装/撤，不再二次判定能不能给。
	 */
	override setInternalTools(tools: readonly InternalMcpToolDef[] | null): void {
		this.internalHostTools = tools ?? [];
		// host 尚未启动时是空操作：启动时 ToolSource 会按 `collectHostTools()` 重读一次。
		this.hostToolSource?.sync(this.collectHostTools());
	}

	/** 宿主工具源条目：插件/项目 MCP 优先（更具体），宿主内置工具重复名不再盖掉前者。 */
	private collectHostTools(): HostToolEntry[] {
		const entries: HostToolEntry[] = [];
		for (const ext of this.options.getExternalTools?.(this.cwd) ?? []) {
			if (!ext?.name) continue;
			entries.push(externalToolEntry(ext));
		}
		for (const tool of this.internalHostTools) {
			if (!tool?.name) continue;
			entries.push(internalToolEntry(tool));
		}
		return entries;
	}

	override applySettingsSnapshot(settings: Record<string, unknown>): void {
		this.liveSettingsOverride = settings as KeelRuntimeSettings;
		if (this.session) {
			this.syncSessionPolicy(this.session);
		}
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return discoverSkillSummaries({ cwd: this.cwd, agentDir: this.options.agentDir });
	}

	private readSettings(): KeelRuntimeSettings {
		return this.liveSettingsOverride ?? this.options.getSettings?.() ?? {};
	}

	private async ensureHost(): Promise<PluginHost> {
		if (this.host) return this.host;
		const base = createDefaultKeelPlugins({
			cwd: this.cwd,
			transport: { agentDir: this.options.agentDir },
		});
		const hostToolSource = createHostToolSource(() => this.collectHostTools());
		const patches = [
			{
				source: "keel-driver",
				...(this.options.transport ? { disable: ["transport-pi-ai"] } : {}),
				insert: [
					createToolSearchPlugin({
						onPromote: (_sid, names) => {
							this.session?.promoteTools(names);
						},
					}),
					createCodemodePlugin(),
					hostToolSource.plugin,
					createSubagentPlugin({
						getHost: () => this.host!,
						getModel: () => this.modelRef ?? { provider: "pending", id: "default" },
						getCwd: () => this.cwd,
						callbacks: {
							onStart: (info) => {
								const childSink = this.activeSink?.onSubagentSpawned?.({
									sessionId: info.sessionId,
									parentSessionId: info.parentSessionId,
									title: info.title,
									description: info.task,
									cwd: this.cwd,
									state: { state: "running" },
								});
								if (childSink) this.subagentSinks.set(info.sessionId, childSink);
							},
							onEvent: (subId, ev) => {
								const childSink = this.subagentSinks.get(subId);
								if (!childSink) return;
								if (ev.type === "text_delta") childSink.onTextDelta(ev.delta);
								else if (ev.type === "thinking_delta") childSink.onThinkingDelta(ev.delta);
								else if (ev.type === "tool_exec_start") childSink.onToolStart(ev.callId, ev.name, ev.args);
								else if (ev.type === "tool_exec_end") {
									const text = ev.result.content
										.map((b) => (b.type === "text" ? b.text : ""))
										.filter(Boolean)
										.join("\n");
									childSink.onToolEnd(ev.callId, ev.result.isError ? { error: text } : { output: text });
								}
							},
							onEnd: (info) => {
								const childSink = this.subagentSinks.get(info.sessionId);
								if (childSink) {
									childSink.onState({
										sessionId: info.sessionId,
										parentSessionId: this.session?.id ?? "",
										state: { state: info.ok ? "completed" : "failed" },
									});
									this.subagentSinks.delete(info.sessionId);
								}
							},
						},
					}),
					createApprovalPlugin({
						decide: (call) => {
							const s = this.readSettings();
							if (s.toolApprovalEnabled === false) return "allow";
							const sink = this.activeSink;
							if (!sink?.supportsApproval || !sink.onApprovalRequest) {
								return "allow";
							}
							const requestId = randomUUID();
							return new Promise<ApprovalDecision>((resolve) => {
								const onAbort = () => {
									this.pendingApprovals.delete(requestId);
									resolve({ allow: false, reason: "Aborted" });
								};
								call.signal.addEventListener("abort", onAbort, { once: true });
								this.pendingApprovals.set(requestId, (decision) => {
									call.signal.removeEventListener("abort", onAbort);
									resolve(decision);
								});
								sink.onApprovalRequest!(requestId, call.tool.name, { ...call.args });
							});
						},
					}),
					createAskUserPlugin({
						ask: async (questions, signal) => {
							const sink = this.activeSink;
							if (!sink?.onAskUserQuestions) {
								return { answers: {}, cancelled: true };
							}
							const uiQuestions: UiQuestion[] = questions.map((q) => ({
								id: q.id,
								question: q.question,
								...(q.header ? { header: q.header } : {}),
								...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
								...(q.options
									? {
											options: q.options.map((o) => ({
												label: o.label,
												...(o.description ? { description: o.description } : {}),
											})),
										}
									: {}),
							}));
							const res = await sink.onAskUserQuestions(uiQuestions, signal);
							if (!res || !Array.isArray(res)) {
								return { answers: {}, cancelled: true };
							}
							const answers: Record<string, string | string[]> = {};
							for (const item of res) {
								if (item.custom?.trim()) {
									answers[item.id] =
										item.selected.length > 0 ? [...item.selected, item.custom.trim()] : item.custom.trim();
								} else if (item.selected.length === 1) {
									answers[item.id] = item.selected[0]!;
								} else {
									answers[item.id] = item.selected;
								}
							}
							return { answers, cancelled: false };
						},
					}),
				],
			},
		];
		const host = new PluginHost(base, patches);
		if (this.options.transport) {
			host.preProvide("transport", this.options.transport);
		}
		await host.start();
		this.host = host;
		this.hostToolSource = hostToolSource;

		// 动态系统提示词槽位：与设置页「系统提示词」编辑器共用同一份模板与槽位单源。
		const composer = host.get("promptComposer");
		composer.addSlot({
			id: "keel-soul",
			priority: 10,
			render: () => this.buildPromptState().effectiveSystemPrompt,
		});

		this.syncAppendixSlot();
		return host;
	}

	private buildPromptState(): {
		promptSourceDefaults: Record<string, string>;
		effectiveSystemPrompt: string;
		toolsSchema: string;
	} {
		const s = this.readSettings();
		const cwd = this.cwd.replace(/\\/g, "/");
		const disabled = this.disabledToolNames(s);
		const onDemand = s.toolLazyLoading ? [...(s.toolOnDemandTools ?? [])] : [];
		const codemodeOnly = s.codemodeMode === "only";

		const allKnownTools: Array<{ name: string; description?: string; parameters?: unknown }> = this.host
			? this.host
					.get("tools")
					.listAll()
					.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
			: DEFAULT_TOOL_DESCRIPTIONS.map((t) => ({ name: t.name, description: t.description }));

		let schemas: Array<{ name: string; description?: string; parameters?: unknown }> = [];
		if (this.host) {
			try {
				const resolved = this.host.get("tools").resolveActive({
					...(disabled.length > 0 ? { disabled } : {}),
					...(onDemand.length > 0 ? { onDemand } : {}),
					...(codemodeOnly ? { codemodeOnly: true } : {}),
				});
				schemas = resolved.schemas.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: t.parameters,
				}));
			} catch {}
		} else {
			const onDemandSet = new Set(onDemand);
			schemas = allKnownTools.filter((t) => {
				if (disabled.includes(t.name)) return false;
				if (codemodeOnly && t.name !== "codemode" && t.name !== "tool_search") return false;
				if (onDemandSet.has(t.name)) return false;
				return true;
			});
		}

		const toolSnippets: Record<string, string> = {};
		for (const t of allKnownTools) {
			if (t.description?.trim()) toolSnippets[t.name] = t.description.trim();
		}

		const lazyOn = Boolean(s.toolLazyLoading);
		const disabledSet = new Set(disabled);
		const catalogTools = lazyOn ? onDemand.filter((n) => !disabledSet.has(n)) : undefined;

		const discovered = discoverPromptContextFiles({ cwd: this.cwd, agentDir: this.options.agentDir });
		const disabledSkills = new Set(s.disabledSkills ?? []);
		const skills = discoverSkillSummaries({ cwd: this.cwd, agentDir: this.options.agentDir }).filter(
			(sk) => !disabledSkills.has(sk.name),
		);

		const promptSourceDefaults: Record<string, string> = resolveSectionTexts({
			cwd,
			systemPromptFile: discovered.systemPromptFile,
			builtinSoul: BUILTIN_SOUL,
			selectedTools: schemas.map((t) => t.name),
			...(lazyOn ? { lazy: true, catalogTools } : {}),
			toolSnippets,
			appendFiles: [...discovered.appendFiles],
			markersGuidance: "",
			contextFiles: discovered.contextFiles.map((f) => ({ path: f.path, content: f.content })),
			skills: skills.map((sk) => ({
				name: sk.name,
				description: sk.description,
				filePath: sk.filePath,
			})),
		});

		const template = s.promptTemplate?.trim() ? s.promptTemplate : DEFAULT_PROMPT_TEMPLATE;
		const disabledTokens = s.promptDisabled !== undefined ? [...s.promptDisabled] : [...DEFAULT_PROMPT_DISABLED];
		const custom = s.customSystemPrompt?.trim() ?? "";

		let effectiveSystemPrompt: string;
		if (s.promptMode === "replace" && custom) {
			effectiveSystemPrompt = custom;
		} else {
			const rendered = renderPromptTemplate(template, promptSourceDefaults, s.promptOverrides, disabledTokens)
				.replace(/\n{3,}/g, "\n\n")
				.trim();
			effectiveSystemPrompt = custom ? `${rendered}\n\n${custom}` : rendered;
		}

		return {
			promptSourceDefaults,
			effectiveSystemPrompt,
			toolsSchema: buildToolsSchemaText(schemas),
		};
	}

	override getPromptPreview(): {
		promptSourceDefaults: Record<string, string>;
		effectiveSystemPrompt: string;
		toolsSchema: string;
	} {
		return this.buildPromptState();
	}

	private syncAppendixSlot(): void {
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		if (!this.host || !this.systemAppendix.trim()) return;
		const composer = this.host.get("promptComposer");
		const text = this.systemAppendix;
		const dispose = composer.addSlot({
			id: "host-appendix",
			priority: 50,
			render: () => text,
		});
		this.appendixCleanup = () => {
			void dispose();
		};
	}

	private transcriptFileOf(sessionId: string): string | null {
		if (!this.options.dataDir) return null;
		return join(this.options.dataDir, "keel-sessions", `${sessionId}.jsonl`);
	}

	private async resolveActiveModel(host: PluginHost): Promise<ModelRef> {
		if (this.modelRef) return this.modelRef;
		const models = await host.get("transport").listModels();
		if (models.length === 0) {
			throw new Error("Keel engine has no configured models. Please configure an API key first.");
		}
		const first = models[0]!;
		this.modelRef = { provider: first.provider, id: first.id };
		return this.modelRef;
	}

	/**
	 * 引擎侧禁用名单：只对**引擎原生工具**成立。
	 *
	 * 宿主工具的上游（`UniversalSession` 的工具桥选单）已经按同一份配置筛过一次；这里再筛就是第二道门——
	 * `toolBridgeByEngine.keel` 一旦与全局设置分叉，就会出现「设置页开着、引擎里关掉」的谎。
	 */
	private disabledToolNames(s: KeelRuntimeSettings): string[] {
		const hostNames = new Set(this.internalHostTools.map((tool) => tool.name));
		return [
			...new Set([
				...(s.disabledAgentTools ?? []),
				...(s.disabledPluginTools ?? []),
				...(this.options.getDisabledTools?.() ?? []),
			]),
		].filter((name) => !hostNames.has(name));
	}

	private syncSessionPolicy(session: AgentSession): void {
		const s = this.readSettings();
		const disabled = this.disabledToolNames(s);
		const onDemand = s.toolLazyLoading ? [...(s.toolOnDemandTools ?? [])] : [];
		const codemodeOnly = s.codemodeMode === "only";
		session.setPolicy({
			...(disabled.length > 0 ? { disabled } : {}),
			...(onDemand.length > 0 ? { onDemand } : {}),
			...(codemodeOnly ? { codemodeOnly: true } : {}),
		});
	}

	private createSessionInstance(host: PluginHost, sessionId: string, transcript: Transcript): AgentSession {
		const model = this.modelRef ?? { provider: "pending", id: "default" };
		const session = new AgentSession({
			id: sessionId,
			cwd: this.cwd,
			host,
			model,
			thinkingLevel: this.thinkingLevel,
			transcript,
			getContextSettings: () => {
				const s = this.readSettings();
				return {
					softCapTokens: s.softCapTokens,
					autoCompactionInstructions: s.autoCompactionInstructions,
				};
			},
		});
		this.syncSessionPolicy(session);
		return session;
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		const host = await this.ensureHost();
		const models = await host.get("transport").listModels();
		return models.map((m) => ({
			id: `${m.provider}/${m.id}`,
			name: m.name,
			provider: m.provider,
			reasoning: m.reasoning,
			contextWindow: m.contextWindow,
			contextWindowSource: "discovered",
			discoverySource: "discovered",
		}));
	}

	override async setModel(modelId: string): Promise<void> {
		const parsed = parseModelId(modelId);
		if (!parsed) return;
		this.modelRef = parsed;
		this.session?.setModel(parsed);
	}

	override setThinkingLevel(level: string): void {
		const valid: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
		const next = valid.includes(level as ThinkingLevel) ? (level as ThinkingLevel) : undefined;
		this.thinkingLevel = next;
		this.session?.setThinkingLevel(next);
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemAppendix = appendix;
		this.syncAppendixSlot();
	}

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): Promise<boolean> {
		const resolver = this.pendingApprovals.get(requestId);
		if (!resolver) return false;
		this.pendingApprovals.delete(requestId);
		if (decision === "approve") {
			resolver("allow");
		} else if (decision === "edit") {
			resolver({ allow: true, ...(editedParams ? { editedArgs: editedParams } : {}) });
		} else {
			resolver({ allow: false, reason });
		}
		return true;
	}

	override async createSession(): Promise<string> {
		const host = await this.ensureHost();
		await this.session?.dispose();
		const sessionId = randomUUID();
		const file = this.transcriptFileOf(sessionId);
		const transcript = file
			? await Transcript.create(file, { sessionId, cwd: this.cwd, leases: sharedLeases, owner: sessionId })
			: Transcript.inMemory({ sessionId, cwd: this.cwd });
		this.session = this.createSessionInstance(host, sessionId, transcript);
		return sessionId;
	}

	override async resumeSession(sessionId: string): Promise<void> {
		const host = await this.ensureHost();
		if (this.session?.id === sessionId) return;
		await this.session?.dispose();
		const file = this.transcriptFileOf(sessionId);
		const transcript = file
			? await Transcript.open(file, { leases: sharedLeases, owner: sessionId })
			: Transcript.inMemory({ sessionId, cwd: this.cwd });
		this.session = this.createSessionInstance(host, sessionId, transcript);
	}

	override async forkSession(sessionId: string, atEntryId?: number): Promise<string> {
		const sourceTranscript =
			this.session?.id === sessionId && this.session.transcript
				? this.session.transcript
				: this.transcriptFileOf(sessionId)
					? await Transcript.open(this.transcriptFileOf(sessionId)!)
					: null;
		if (!sourceTranscript) return "";
		const ownSource = sourceTranscript !== this.session?.transcript;
		try {
			const entries = sourceTranscript.getBranchPath();
			const targetEntry =
				typeof atEntryId === "number" && atEntryId >= 0 && atEntryId < entries.length
					? entries[atEntryId]
					: entries[entries.length - 1];
			if (!targetEntry) return "";
			const newId = randomUUID();
			const targetFile = this.transcriptFileOf(newId);
			if (!targetFile) return "";
			const forked = await sourceTranscript.fork(targetEntry.id, targetFile);
			const forkedId = forked.sessionId;
			forked.release();
			return forkedId;
		} finally {
			if (ownSource) sourceTranscript.release();
		}
	}

	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return [
			{ name: "compact", description: "Compact conversation history into a summary", source: "extension" },
			{ name: "keel-plugins", description: "Inspect active Keel engine plugin tree", source: "extension" },
		];
	}

	override async execSlashCommand(
		name: string,
		_args: string,
		context?: {
			emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			sink?: AgentEventSink;
		},
	): Promise<boolean> {
		if (name === "compact") {
			if (!this.session) {
				context?.emitNotice?.("warning", "当前没有活跃会话可压缩", "No active session to compact");
				return true;
			}
			const host = await this.ensureHost();
			const model = await this.resolveActiveModel(host);
			this.session.setModel(model);
			const summary = await this.session.compactNow();
			context?.emitNotice?.(
				"info",
				`上下文已压缩（摘要 ${summary.length} 字）`,
				`Context compacted (${summary.length} chars summary)`,
			);
			return true;
		}
		if (name === "keel-plugins") {
			const host = await this.ensureHost();
			const dump = host.dump();
			const lines = dump.plugins.map(
				(p) => `${p.enabled ? "✓" : "✗"} ${p.id} (${p.replacedBy ? `replaced by ${p.replacedBy}` : p.source})`,
			);
			const text = `Keel Engine Plugins:\n${lines.join("\n")}`;
			context?.sink?.onTextDelta(text);
			context?.sink?.onTurnComplete();
			return true;
		}
		return false;
	}

	override async sendPrompt(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		const host = await this.ensureHost();
		if (!this.session) {
			const sid = await this.createSession();
			sink.onSessionStarted?.(sid);
		}
		const session = this.session!;
		const model = await this.resolveActiveModel(host);
		session.setModel(model);
		this.syncSessionPolicy(session);
		this.activeSink = sink;

		const unsubMeter = session.meter.subscribe((snap) => {
			if (snap.contextTokens !== null) {
				sink.onUsageUpdate?.({
					contextTokens: snap.contextTokens,
					contextWindow: snap.contextWindow,
				});
			}
		});
		const initialSnap = session.meter.getSnapshot();
		if (initialSnap.contextTokens !== null) {
			sink.onUsageUpdate?.({
				contextTokens: initialSnap.contextTokens,
				contextWindow: initialSnap.contextWindow,
			});
		}

		const unsub = session.subscribe((ev: TurnEvent) => {
			if (ev.type === "text_delta") {
				sink.onTextDelta(ev.delta);
			} else if (ev.type === "thinking_delta") {
				sink.onThinkingDelta(ev.delta);
			} else if (ev.type === "tool_exec_start") {
				sink.onToolStart(ev.callId, ev.name, ev.args);
			} else if (ev.type === "tool_exec_end") {
				const text = ev.result.content
					.map((b) => (b.type === "text" ? b.text : ""))
					.filter(Boolean)
					.join("\n");
				sink.onToolEnd(ev.callId, ev.result.isError ? { error: text } : { output: text });
			}
		});

		try {
			const userInput = buildUserContent(prompt, attachments);
			const result = await session.submit(userInput);
			if (result.finalMessage?.stopReason === "error" && result.finalMessage.errorMessage) {
				sink.onError(result.finalMessage.errorMessage);
			} else if (result.maxStepsReached) {
				sink.onError(`Reached max tool steps limit (${result.steps}).`);
			}
			const usagePayload = session.meter.finishTurn();
			sink.onTurnComplete({
				model: `${model.provider}/${model.id}`,
				...(usagePayload ? { usage: usagePayload } : {}),
			});
		} catch (error) {
			sink.onError(error instanceof Error ? error : String(error));
		} finally {
			unsub();
			unsubMeter();
			if (this.activeSink === sink) {
				this.activeSink = null;
			}
		}
	}

	override async abort(): Promise<void> {
		this.session?.abort();
	}

	override async dispose(): Promise<void> {
		for (const [, resolve] of this.pendingApprovals) {
			resolve({ allow: false, reason: "Driver disposed" });
		}
		this.pendingApprovals.clear();
		this.subagentSinks.clear();
		this.activeSink = null;
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		await this.session?.dispose();
		this.session = null;
		await this.host?.dispose();
		this.host = null;
	}
}
