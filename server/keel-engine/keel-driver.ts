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
	createDelegateModeGate,
	createPlanModeGate,
	discoverPromptContextFiles,
	discoverSkillSummaries,
	fsPromptContextSource,
	resolveProfile,
	textResult,
	type ApprovalDecision,
	type ApprovalPreDecision,
	type ToolCallContext,
	type HostToolEntry,
	type HostToolSource,
	type ModelRef,
	type ModelTransport,
	type DelegateModeGate,
	type PlanModeGate,
	type PluginDef,
	type ToolPolicy,
	type PromptContextSource,
	type ProfilePatch,
	type ThinkingLevel,
	type ToolExposure,
	type TurnEvent,
} from "../../keel-engine/src/index.js";
import type { PromptAttachment, SlashCommandInfo, UiQuestion, AgentEngineCapabilities } from "../protocol.js";
import { isInsideRoots } from "../path-boundary.js";
import type { InternalMcpToolDef } from "../universal/internal-mcp.js";
import { ApprovalBridge } from "./keel-approval-bridge.js";
import { CANCELLED, fromQuestionResult, toUiQuestions } from "./ask-user-bridge.js";
import { SubagentSinkBridge } from "./subagent-sink-bridge.js";
import type { HostDelegatePolicy } from "../delegate-bridge.js";
import { deriveKeelCapabilities } from "./keel-capabilities.js";
import { startKeelEngine } from "./keel-engine.js";
import { createTranscript, forkTranscript, resumeTranscript, transcriptPathOf } from "./keel-transcript.js";
import type { RemoteSshTransport } from "./keel-ssh-backend.js";
import { collectHostToolEntries } from "./keel-host-tools.js";
import { buildKeelPlan, type KeelPlan } from "./keel-plan.js";
import { runKeelTurn, steerKeelSession } from "./keel-turn.js";
import { buildToolPolicy, createKeelSession, resolveDisabledTools } from "./keel-session.js";
import { buildKeelProfile } from "./keel-profile.js";
import { buildKeelPrompt, collectPromptToolSnapshot, type KeelPromptState } from "./keel-prompt.js";
import { BUILTIN_TOOL_SUMMARY } from "../core/contracts/tool-descriptions.js";
import type { HostPlanModePolicy } from "../plan-mode-bridge.js";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type AgentSubagentSink,
	type DriverModelInfo,
	type SteerOutcome,
} from "../universal/driver-base.js";

const sharedLeases = new TranscriptLeaseRegistry();

export type { KeelExternalTool } from "./keel-external-tool.js";
import type { KeelExternalTool } from "./keel-external-tool.js";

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
	readonly planModePromptMode?: "append" | "replace";
	readonly planModePrompt?: string;
	readonly toolApprovalEnabled?: boolean;
}

export interface KeelDriverOptions {
	readonly dataDir?: string;
	readonly agentDir?: string;
	/** 测试可注入假 ModelTransport，生产默认走 PiAiTransport(agentDir)。 */
	readonly transport?: ModelTransport;
	/**
	 * 远程工作区（`ssh://user@host:port/path`）：给了就整行替换执行载体，`remoteSsh` 能力位随之变真。
	 * 只接宿主已连接的 SSH 服务（`server/remote-ssh-service.ts`），引擎不自己建连接。
	 */
	readonly remote?: { readonly uri: string; readonly root: string; readonly transport: RemoteSshTransport };
	/** 沙盒工作区根：给了就换沙盒载体（IO 限制在副本内，`exec` 一律拒绝）。 */
	readonly sandbox?: { readonly root: string };
	/** 宿主侧动态提供的插件工具与 MCP 工具（`svc.pluginToolsProvider(cwd)`）。 */
	readonly getExternalTools?: (cwd: string) => readonly KeelExternalTool[];
	/** 提示词上下文来源（项目 AGENTS.md / 技能）：端口，默认走本地磁盘实现。 */
	readonly contextSource?: PromptContextSource;
	/**
	 * 计划模式策略（宿主单源，`server/plan-mode-bridge.ts`）。不给 = 该引擎没有计划门禁：
	 * 开关拨不动、能力位 `planMode` 也不会点亮（宁可不给，也不假装只读）。
	 */
	readonly planModePolicy?: HostPlanModePolicy;
	/** 委派（审查者）模式策略（宿主单源，`server/delegate-bridge.ts`）。不给 = 该引擎没有委派门禁。 */
	readonly delegateModePolicy?: HostDelegatePolicy;
	/**
	 * 审批规则库（宿主单源，`server/approval-rule-decider.ts`）：命中 allow/deny 就不弹窗。
	 * 不给 = 所有非只读调用都走人工审批（当前行为）。
	 */
	readonly approvalDecider?: (call: ToolCallContext) => ApprovalPreDecision;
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

/**
 * 独立 `keel` 引擎的进程内驱动（基于 `keel-engine/`，零依赖 `pi-coding-agent` 与 `server/core/runtime/`）。
 * 完整支持：7 件套编码工具、多模态附件、WebUI 审批弹窗、原生问卷、树形分叉、`/compact`、
 * QuickJS `codemode`、宿主 `mcp.json`/插件工具、原生子代理、上下文软上限与全套原生设置联动。
 */
export class KeelAgentDriver extends BaseAgentDriver {
	readonly id = "keel";
	readonly name = "Keel";
	// 审批回执里的 `editedArgs` 由内核 approval 插件套到工具调用参数上。
	readonly supportsApprovalEdit = true;

	/**
	 * `AgentCapabilities` 也是投影：从 `getEngineCapabilities()` 反推，不再手写第二张表。
	 * 结构性项（模型/思维档/问卷/通道）本就与插件树无关，仍在这里如实写。
	 */
	get capabilities(): AgentCapabilities {
		const caps = this.getEngineCapabilities();
		return {
			supportsTreeFork: caps.treeFork,
			supportsHistoryEdit: caps.messageEdit,
			supportsToolPromptOverride: caps.toolPromptOverride,
			supportsModelSwitch: true,
			supportsThinkingLevels: true,
			supportsAskUser: true,
			nativeAskUser: true,
			supportsSubagents: caps.subagents,
			supportsSteering: caps.steer,
			mcpTransport: "none",
			// 宿主工具经进程内 ToolSource 进 ToolRegistry（不跑 MCP，也不该再申明 http）。
			inProcessTools: true,
		};
	}

	/**
	 * 能力位只有一个来源：注册面 + keel 的结构性事实（`keel-capabilities.ts`）。
	 * host 未启动时工具面为空 → 工具类能力位为假；首轮投递宿主工具后快照链自然翻真。
	 */
	override getEngineCapabilities(): AgentEngineCapabilities {
		// 门禁随策略：宿主没给计划模式策略 = 没装计划门禁，能力位不许点亮。
		const gates = [
			...(this.options.planModePolicy ? (["plan"] as const) : []),
			...(this.options.delegateModePolicy ? (["delegate"] as const) : []),
		];
		const backends = this.options.remote
			? (["local", "ssh"] as const)
			: this.options.sandbox
				? (["local", "sandbox"] as const)
				: (["local"] as const);
		const host = this.host;
		if (!host) return deriveKeelCapabilities({ gates, backends, tools: [], services: this.resolvePlannedServices() });
		return deriveKeelCapabilities({
			gates,
			backends,
			tools: host
				.get("tools")
				.listAll()
				.map((tool) => tool.name),
			services: [...host.dump().services],
		});
	}

	private readonly options: KeelDriverOptions;
	private readonly approvals = new ApprovalBridge({
		sink: () => this.activeSink,
		enabled: () => this.readSettings().toolApprovalEnabled !== false,
	});
	private readonly subagents = new SubagentSinkBridge({ sink: () => this.activeSink, cwd: () => this.cwd });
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
	private planGate: PlanModeGate | null = null;
	private planMode = false;
	private delegateGate: DelegateModeGate | null = null;
	private delegateMode = false;
	private profilePlan: KeelPlan | null = null;
	private plannedServices: readonly string[] | null = null;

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
		// Profile 里烘了 cwd（执行载体、项目上下文、MCP 工具）：换了工作区就重算。
		this.profilePlan = null;
		this.plannedServices = null;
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

	/**
	 * 计划模式：宿主拨开关，引擎真的拦住写操作（判定单源在 `server/core/runtime/plan-mode.ts`）。
	 * 提示词槽是实时的，所以这里只需拨门与重存状态——不需要重建会话。
	 */
	override setPlanMode(enabled: boolean): void {
		this.planMode = enabled;
		this.planGate?.setEnabled(enabled);
	}

	override setDelegateMode(enabled: boolean): void {
		this.delegateMode = enabled;
		this.delegateGate?.setEnabled(enabled);
	}

	/** 宿主工具源条目：插件/项目 MCP 优先（更具体），宿主内置工具重复名不再盖掉前者。 */
	private collectHostTools(): HostToolEntry[] {
		return collectHostToolEntries({
			external: this.options.getExternalTools?.(this.cwd) ?? [],
			internal: this.internalHostTools,
		});
	}

	override applySettingsSnapshot(settings: Record<string, unknown>): void {
		this.liveSettingsOverride = settings as KeelRuntimeSettings;
		if (this.session) {
			this.syncSessionPolicy(this.session);
		}
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return this.contextSource()
			.skills({ cwd: this.cwd, agentDir: this.options.agentDir })
			.map((s) => ({ ...s }));
	}

	/** 上下文来源端口（默认本地磁盘）：换实现（设置注入 / 远程工作区）不用改驱动。 */
	private contextSource(): PromptContextSource {
		return this.options.contextSource ?? fsPromptContextSource;
	}

	private readSettings(): KeelRuntimeSettings {
		return this.liveSettingsOverride ?? this.options.getSettings?.() ?? {};
	}

	/**
	 * 未启动时的服务面：按 Profile 的 `provides`（注册契约）算。
	 * 工具面不猜——工具名只能从注册表读，猜出来就又是“声明”。
	 */
	private resolvePlannedServices(): readonly string[] {
		if (!this.plannedServices) {
			const { base, patches } = this.buildProfilePlan();
			const enabled = resolveProfile(base, patches).rows.filter((row) => row.enabled);
			this.plannedServices = [...new Set(enabled.flatMap((row) => row.provides))];
		}
		return this.plannedServices;
	}

	/** Profile 装配计划（纯构造，无副作用）：host 启动与「未启动时的能力面」共用同一份。 */
	private buildProfilePlan(): KeelPlan {
		if (this.profilePlan) return this.profilePlan;
		this.profilePlan = buildKeelPlan({
			cwd: this.cwd,
			...(this.options.agentDir ? { agentDir: this.options.agentDir } : {}),
			...(this.options.dataDir ? { dataDir: this.options.dataDir } : {}),
			...(this.options.remote ? { remote: this.options.remote } : {}),
			...(this.options.sandbox ? { sandboxRoot: this.options.sandbox.root } : {}),
			...(this.options.transport ? { transport: this.options.transport } : {}),
			hostTools: () => this.internalHostTools,
			...(this.options.getExternalTools ? { externalTools: this.options.getExternalTools } : {}),
			...(this.options.planModePolicy ? { planModePolicy: this.options.planModePolicy } : {}),
			...(this.options.delegateModePolicy ? { delegateModePolicy: this.options.delegateModePolicy } : {}),
			...(this.options.approvalDecider ? { approvalDecider: this.options.approvalDecider } : {}),
			approvals: this.approvals,
			subagents: this.subagents,
			leases: sharedLeases,
			session: () => this.session,
			host: () => this.host,
			model: () => this.modelRef,
			sink: () => this.activeSink,
		});
		return this.profilePlan;
	}

	private async ensureHost(): Promise<PluginHost> {
		if (this.host) return this.host;
		const plan = this.buildProfilePlan();
		const { host } = await startKeelEngine(plan, {
			planMode: this.planMode,
			delegateMode: this.delegateMode,
			...(this.options.transport ? { transport: this.options.transport } : {}),
			slots: {
				// `replace` 且填了自定义文案时，计划模式提示词就是整个系统提示词（与设置页语义一致）。
				soul: () => (this.planPromptReplacesSoul() ? "" : this.buildPromptState().effectiveSystemPrompt),
				planMode: () => {
					if (!this.planMode || !this.options.planModePolicy) return "";
					const s = this.readSettings();
					return this.options.planModePolicy.prompt(
						s.planModePromptMode === "replace" ? "replace" : "append",
						s.planModePrompt ?? "",
					);
				},
				delegateMode: () => {
					if (!this.delegateMode || !this.options.delegateModePolicy) return "";
					return this.options.delegateModePolicy.prompt();
				},
			},
		});
		this.host = host;
		this.hostToolSource = plan.hostToolSource;
		this.planGate = plan.planGate;
		this.delegateGate = plan.delegateGate;
		this.syncAppendixSlot();
		return host;
	}

	private planPromptReplacesSoul(): boolean {
		const s = this.readSettings();
		return this.planMode && s.planModePromptMode === "replace" && Boolean(s.planModePrompt?.trim());
	}

	/** 本轮工具策略：禁用 / 延迟加载 / codemode-only，与 `syncSessionPolicy` 同源。 */
	private promptToolPolicy(s: KeelRuntimeSettings): ToolPolicy {
		const disabled = this.disabledToolNames(s);
		const onDemand = s.toolLazyLoading ? [...(s.toolOnDemandTools ?? [])] : [];
		return {
			...(disabled.length > 0 ? { disabled } : {}),
			...(onDemand.length > 0 ? { onDemand } : {}),
			...(s.codemodeMode === "only" ? { codemodeOnly: true } : {}),
		};
	}

	/** 提示词组装本身是纯函数（`keel-prompt.ts`）；这里只负责取设置、注册面快照与上下文发现。 */
	private buildPromptState(): KeelPromptState {
		const s = this.readSettings();
		const policy = this.promptToolPolicy(s);
		const snapshot = collectPromptToolSnapshot({
			...(this.host ? { registry: this.host.get("tools") } : {}),
			policy,
			fallback: BUILTIN_TOOL_SUMMARY,
		});
		const disabledSkills = new Set(s.disabledSkills ?? []);
		const skills = this.contextSource()
			.skills({ cwd: this.cwd, agentDir: this.options.agentDir })
			.filter((skill) => !disabledSkills.has(skill.name));
		return buildKeelPrompt({
			settings: s,
			cwd: this.cwd,
			disabledTools: policy.disabled ?? [],
			tools: snapshot,
			context: this.contextSource().discover({ cwd: this.cwd, agentDir: this.options.agentDir }),
			skills,
		});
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
		return transcriptPathOf(this.options.dataDir, sessionId);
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

	private disabledToolNames(s: KeelRuntimeSettings): string[] {
		return resolveDisabledTools({
			settings: s,
			hostToolNames: this.internalHostTools.map((tool) => tool.name),
			extraDisabled: this.options.getDisabledTools?.() ?? [],
		});
	}

	private syncSessionPolicy(session: AgentSession): void {
		const s = this.readSettings();
		session.setPolicy(buildToolPolicy({ settings: s, disabled: this.disabledToolNames(s) }));
	}

	private createSessionInstance(host: PluginHost, sessionId: string, transcript: Transcript): AgentSession {
		const settings = this.readSettings();
		return createKeelSession({
			id: sessionId,
			cwd: this.cwd,
			host,
			model: this.modelRef,
			thinkingLevel: this.thinkingLevel,
			transcript,
			policy: buildToolPolicy({ settings, disabled: this.disabledToolNames(settings) }),
			getContextSettings: () => ({
				softCapTokens: this.readSettings().softCapTokens,
				autoCompactionInstructions: this.readSettings().autoCompactionInstructions,
			}),
		});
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
		return this.approvals.respond(requestId, decision, editedParams, reason);
	}

	override async createSession(): Promise<string> {
		const host = await this.ensureHost();
		await this.session?.dispose();
		const sessionId = randomUUID();
		const transcript = await createTranscript({
			dataDir: this.options.dataDir,
			sessionId,
			cwd: this.cwd,
			leases: sharedLeases,
		});
		this.session = this.createSessionInstance(host, sessionId, transcript);
		return sessionId;
	}

	override async resumeSession(sessionId: string): Promise<void> {
		const host = await this.ensureHost();
		if (this.session?.id === sessionId) return;
		await this.session?.dispose();
		const transcript = await resumeTranscript({
			dataDir: this.options.dataDir,
			sessionId,
			cwd: this.cwd,
			leases: sharedLeases,
		});
		this.session = this.createSessionInstance(host, sessionId, transcript);
	}

	override async forkSession(sessionId: string, atEntryId?: number): Promise<string> {
		// 当前会话的转录是借来的（borrowed），落盘那份读进来后归 forkTranscript 还租约。
		// 端口带可选 `fork`：当前会话直接借它的转录，不再另存一份具体类引用。
		const own = this.session?.id === sessionId ? (this.session.transcriptStore ?? null) : null;
		// 不是当前会话时从磁盘读一份（不占租约：只读分支路径，分叉目标由 forkTranscript 新建）。
		const file = this.transcriptFileOf(sessionId);
		const source = own ?? (file ? await Transcript.open(file) : null);
		if (!source) return "";
		return forkTranscript({
			source,
			borrowed: Boolean(own),
			newSessionId: randomUUID(),
			dataDir: this.options.dataDir,
			atEntryId,
		});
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
		await runKeelTurn({
			session,
			sink,
			model,
			prompt,
			...(attachments ? { attachments } : {}),
			setActiveSink: (next) => {
				this.activeSink = next;
			},
		});
	}

	/**
	 * 轮中注入：走的是同一条投递门（`submit(…, "steer")`），不是旁路开关。
	 *
	 * 相位判定与投递必须在**同一拍**完成（中间没有 await）：否则一轮刚好收口时会变成
	 * “回执已注入、实际开了新一轮”，宿主又回落一次，同一段话会被投两遍。
	 */
	override async steer(prompt: string, attachments?: PromptAttachment[]): Promise<SteerOutcome> {
		return steerKeelSession(this.session, prompt, attachments);
	}

	override async abort(): Promise<void> {
		this.approvals.cancelAll("Aborted");
		this.session?.abort();
	}

	override async dispose(): Promise<void> {
		this.approvals.cancelAll("Driver disposed");
		this.subagents.clear();
		this.activeSink = null;
		this.appendixCleanup?.();
		this.appendixCleanup = null;
		await this.session?.dispose();
		this.session = null;
		await this.host?.dispose();
		this.host = null;
	}
}
