import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import { ENGINE_CATALOG } from "../../engine-catalog.js";
import {
	AcpAgentDriver,
	ensureAcpAdapterLaunch,
	hasAcpAdapterAvailable,
	resolveAcpAdapterLaunch,
	type AcpClientCapabilities,
	type AcpConnection,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";
import {
	CLAUDE_CODE_MODELS,
	CLAUDE_MAX_INLINE_IMAGE_BYTES,
	CLAUDE_PERMISSION_MODE_OPTIONS,
	CLAUDE_THINKING_LEVELS,
	buildClaudeSpawnEnv,
	currentClaudePermissionMode,
	discoverClaudeSkills,
	listClaudeModels,
	normalizeClaudeModelId,
	resolveClaudeAgentDir,
	resolveClaudeModelId,
	setClaudePermissionMode,
	splitClaudeModelId,
	type ClaudeCatalogOptions,
} from "./claude-catalog.js";

const CLAUDE_ACP_CANDIDATES = ["claude-agent-acp", "claude-code-acp"] as const;
const CLAUDE_ACP_INSTALL_PACKAGE = ENGINE_CATALOG.claude.acpPackageName;
/** Binary names first (what we run), then the package names that may provide them. */
const CLAUDE_ACP_PACKAGES = [
	CLAUDE_ACP_INSTALL_PACKAGE,
	// 旧包名仍可能已在本机装着：认它就能直接跑，不必先重装；安装/更新只认上面那一个。
	"@zed-industries/claude-agent-acp",
	"@zed-industries/claude-code-acp",
] as const;
const CLAUDE_ACP_INSTALL_HINT = `npm i -g ${CLAUDE_ACP_INSTALL_PACKAGE}`;

export interface ClaudeAcpDriverOptions extends ClaudeCatalogOptions {
	/** Explicit path to the Claude ACP adapter binary (`claude-agent-acp` / `claude-code-acp`). */
	acpExecutablePath?: string;
	/** Explicit path to the `claude` CLI when a candidate is resolved through it. */
	executablePath?: string;
	/** Extra args appended after the resolved adapter entrypoint. */
	extraArgs?: string[];
	/** Automatically install `@agentclientprotocol/claude-agent-acp` via `npm i -g` when missing (default: true). */
	autoInstall?: boolean;
}

export function hasClaudeAcpAdapter(options: { executablePath?: string; cwd?: string } = {}): boolean {
	return hasAcpAdapterAvailable({
		label: "Claude Code ACP",
		candidates: CLAUDE_ACP_CANDIDATES,
		packageNames: CLAUDE_ACP_PACKAGES,
		executablePath: options.executablePath,
		cwd: options.cwd,
		installHint: CLAUDE_ACP_INSTALL_HINT,
	});
}

export class ClaudeAcpDriver extends AcpAgentDriver {
	readonly id = "claude-code";
	readonly name = "Claude Code";
	// 引擎目录 id 与驱动 id 不同：`claude-code/` 是已落盘模型 id 的命名空间，不能跟着改。
	readonly engineId = "claude";
	readonly builtinModels = CLAUDE_CODE_MODELS;
	readonly normalizeModelId = normalizeClaudeModelId;
	readonly maxInlineImageBytes = CLAUDE_MAX_INLINE_IMAGE_BYTES;
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		// 轮中插队由 ACP 基类按 `initialize._meta.steering.supported` 判定，
		// 这里不再重复声明「可能有」——广告才是唯一真相。
		mcpTransport: "http",
	};

	private readonly agentDir: string;
	private model: string;
	private thinkingLevel = "medium";

	constructor(
		cwd: string,
		private readonly options: ClaudeAcpDriverOptions = {},
	) {
		super(cwd, options);
		this.agentDir = resolveClaudeAgentDir(options.agentDir);
		this.model = resolveClaudeModelId(options.defaultModel);
	}

	protected override get acpLabel(): string {
		return "Claude ACP";
	}

	protected override getDefaultNativeSlashCommands() {
		return [{ name: "compact", description: "Compact conversation context", input: { hint: "[instructions]" } }];
	}

	/**
	 * 只加自己那份扩展位：原生子会话（RFD）由基类按 `capabilities.supportsSubagents` 自动声明。
	 * 声明 `session.compaction` 才拿到压缩生命周期（`compaction_update` / `compaction_summary_chunk`）；
	 * 不声明时适配器会退回一个不带摘要的合成「Compact conversation」工具调用。
	 */
	protected override getClientCapabilities(): AcpClientCapabilities {
		return { ...super.getClientCapabilities(), session: { compaction: {} } };
	}

	protected override getCurrentModel(): string {
		return this.model.replace(/^claude-code\//, "");
	}

	/**
	 * 只有 CLI 自己解析的模型（内置别名 default/opus/sonnet/haiku）窗口才可信。
	 *
	 * 外部服务商模型（`<provider>/<model>`）CLI 不认识，`usage_update.size` 只是适配器的 1M
	 * 兜底值（实测 `auto/deepseek-v4.1-flash` → `size: 1000000`）。这种分母比「未知」更误导，
	 * 外接模型的窗口请写在 models.json 的 `contextWindow` 里（那条优先级最高）。
	 */
	protected override get contextWindowTrusted(): boolean {
		const current = this.getCurrentModel();
		return CLAUDE_CODE_MODELS.some((m) => m.id === current);
	}

	/** Anthropic 的 `input_tokens` 不含缓存计数（适配器注释同此），不要再减一次。 */
	protected override get acpUsageInputIncludesCache(): boolean {
		return false;
	}

	private adapterOptions(cwd: string) {
		return {
			label: this.acpLabel,
			candidates: CLAUDE_ACP_CANDIDATES,
			packageNames: CLAUDE_ACP_PACKAGES,
			executablePath: this.options.acpExecutablePath ?? this.options.executablePath,
			args: this.options.extraArgs ?? [],
			cwd,
			installPackage: CLAUDE_ACP_INSTALL_PACKAGE,
			autoInstall: this.options.autoInstall,
			installHint: CLAUDE_ACP_INSTALL_HINT,
		};
	}

	private buildEnv(): Record<string, string | undefined> | undefined {
		const { model: targetModel, provider: targetProvider } = splitClaudeModelId(this.model);
		const env: Record<string, string | undefined> = targetProvider
			? { ...buildClaudeSpawnEnv({ agentDir: this.agentDir, provider: targetProvider }) }
			: {};
		if (targetModel && targetModel !== "default") {
			env.ANTHROPIC_MODEL = targetModel;
		}
		return Object.keys(env).length > 0 ? env : undefined;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveAcpAdapterLaunch(this.adapterOptions(cwd));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
		const launch = await ensureAcpAdapterLaunch(this.adapterOptions(cwd));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const { model: targetModel } = splitClaudeModelId(this.model);
		if (targetModel && targetModel !== "default") {
			await this.trySetSessionModel(connection, sessionId, targetModel);
			await this.trySetConfigOption(connection, sessionId, "model", targetModel);
		}
		const rawMode = this.currentPermissionMode();
		const mode = rawMode === "manual" ? "default" : rawMode;
		if (mode) {
			await this.trySetSessionMode(connection, sessionId, mode);
		}
		if (this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "reasoning_effort", this.thinkingLevel);
		}
	}

	override permissionModeOptions(): string[] {
		return CLAUDE_PERMISSION_MODE_OPTIONS;
	}

	override currentPermissionMode(): string {
		return currentClaudePermissionMode();
	}

	override setPermissionMode(mode: string): void {
		setClaudePermissionMode(mode);
	}

	override async setModel(modelId: string): Promise<void> {
		this.model = resolveClaudeModelId(modelId);
	}

	override setThinkingLevel(level: string): void {
		this.thinkingLevel = CLAUDE_THINKING_LEVELS.includes(level) ? level : "medium";
	}

	override getSupportedThinkingLevels(): string[] {
		return [...CLAUDE_THINKING_LEVELS];
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return listClaudeModels(this.agentDir);
	}

	override async getSkills(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return discoverClaudeSkills({ cwd: this.cwd, agentDir: this.agentDir });
	}
}
