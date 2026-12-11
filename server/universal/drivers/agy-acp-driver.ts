import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import { AcpAgentDriver, type AcpConnection, type AcpInitializeResult, type AcpLaunchSpec } from "../acp/index.js";
import { AgyDriver, type AgyDriverOptions } from "./agy.js";

const AGY_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export class AgyAcpDriver extends AcpAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: true,
		supportsSubagents: true,
		mcpTransport: "http",
	};

	private readonly catalog: AgyDriver;
	private model = "default";
	private thinkingLevel = "medium";
	private thinkingLevelExplicit = false;

	constructor(
		cwd: string,
		private readonly options: AgyDriverOptions = {},
	) {
		super(cwd, options);
		this.catalog = new AgyDriver(cwd, options);
	}

	protected override get acpLabel(): string {
		return "Agy ACP";
	}

	/**
	 * agy（Gemini）的 `usage.inputTokens` 已含缓存（`promptTokenCount` 含 cached），
	 * 所以这里明确保留基类默认：`parseAcpUsage` 要减一次才是不含缓存的净输入。
	 */
	protected override get acpUsageInputIncludesCache(): boolean {
		return true;
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("agy", { executablePath: this.options.executablePath, cwd });
		const args = [...launch.args, "acp", "--stdio", "--disable-telemetry", "--dangerously-skip-permissions"];
		return { file: launch.file, args };
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const hasExplicitModel = Boolean(this.model && this.model !== "default");
		if (hasExplicitModel) {
			const resolvedModel = this.catalog.resolveModelId(this.model, this.thinkingLevel) ?? this.model;
			await this.trySetConfigOption(connection, sessionId, "model", this.model);
			await this.trySetSessionModel(connection, sessionId, resolvedModel);
		}
		if (
			(hasExplicitModel || this.thinkingLevelExplicit) &&
			this.thinkingLevel &&
			AGY_EFFORT_LEVELS.has(this.thinkingLevel)
		) {
			await this.trySetConfigOption(connection, sessionId, "thought_level", this.thinkingLevel);
		}
	}

	async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^agy\//, "");
		await this.catalog.setModel(modelId);
		const supported = this.catalog.getSupportedThinkingLevels(modelId);
		if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
			this.thinkingLevel = this.catalog.getDefaultThinkingLevel(modelId);
		}
	}

	setThinkingLevel(level: string): void {
		const supported = this.catalog.getSupportedThinkingLevels(this.model);
		this.thinkingLevel =
			supported.length === 0 || supported.includes(level) ? level : this.catalog.getDefaultThinkingLevel(this.model);
		this.thinkingLevelExplicit = true;
		this.catalog.setThinkingLevel(this.thinkingLevel);
	}

	getDefaultThinkingLevel(modelId?: string): string {
		return this.catalog.getDefaultThinkingLevel(modelId);
	}

	getSupportedThinkingLevels(modelId?: string): string[] {
		return this.catalog.getSupportedThinkingLevels(modelId);
	}

	getDiscoveryState() {
		return this.catalog.getDiscoveryState();
	}

	async listModels(forceRefresh = false): Promise<DriverModelInfo[]> {
		return this.catalog.listModels(forceRefresh);
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		await this.catalog.dispose();
	}
}
