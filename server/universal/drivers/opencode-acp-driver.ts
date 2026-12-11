import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import {
	isModelProtocolSupportedByEngine,
	listCustomModelsFromConfig,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";
import { AcpAgentDriver, type AcpConnection, type AcpInitializeResult, type AcpLaunchSpec } from "../acp/index.js";

const execFileAsync = promisify(execFile);

const OPENCODE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface OpenCodeAcpDriverOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

/** 探测本机 OpenCode (`opencode`) CLI 是否可用及版本号。 */
export async function probeOpenCode(
	executablePath?: string,
	refresh = false,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("opencode", executablePath, refresh);
	return result.available && result.version
		? { ...result, version: result.version.replace(/^opencode\s+/i, "") }
		: result;
}

/**
 * 解析 `opencode models` 输出中的模型行（每行通常为 `<provider>/<model>`，
 * 末尾可能附带空格分隔的描述或标签）。
 */
export function parseOpenCodeModelsOutput(stdout: string): DiscoveredCliModel[] {
	const models: DiscoveredCliModel[] = [
		{
			id: "default",
			name: "OpenCode config default",
			provider: "opencode",
			contextWindowSource: "unknown",
			discoverySource: "builtin",
		},
	];
	const seen = new Set<string>(["default"]);
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
		if (!line || line.startsWith("#") || line.startsWith("─")) continue;
		const match = line.match(/^([a-z0-9._-]+(?:\/[a-z0-9._:-]+)+)(?:\s+(.+))?$/i);
		if (!match) continue;
		const id = match[1].trim();
		const desc = match[2]?.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({
			id,
			name: desc ? `${id} (${desc})` : id,
			provider: "opencode",
			contextWindowSource: "unknown",
			discoverySource: "discovered",
		});
	}
	return models;
}

function opencodeNpmPackageForProtocol(protocol: string): string {
	switch (protocol) {
		case "anthropic-messages":
			return "@ai-sdk/anthropic";
		case "google-generative-ai":
			return "@ai-sdk/google";
		case "openai-responses":
			return "@ai-sdk/openai";
		default:
			return "@ai-sdk/openai-compatible";
	}
}

export function buildOpenCodeCustomConfigEnv(agentDir?: string): Record<string, string> | undefined {
	if (!agentDir) return undefined;
	const custom = listCustomModelsFromConfig(agentDir, (entry) =>
		isModelProtocolSupportedByEngine("opencode", entry, entry.baseUrl),
	);
	if (custom.length === 0) return undefined;

	const grouped = new Map<string, typeof custom>();
	for (const entry of custom) {
		const list = grouped.get(entry.providerId) ?? [];
		list.push(entry);
		grouped.set(entry.providerId, list);
	}

	const providers: Record<string, Record<string, unknown>> = {};
	for (const [providerId, entries] of grouped) {
		const cred = resolveProviderCredential(agentDir, providerId);
		const first = entries[0];
		const baseURL = cred.baseUrl ?? first.baseUrl;
		const protocol = resolveModelProtocol(cred.api ?? first.api, providerId, first.modelId);
		const options: Record<string, unknown> = {
			...(baseURL ? { baseURL } : {}),
			...(cred.apiKey ? { apiKey: cred.apiKey } : {}),
			...(cred.headers && Object.keys(cred.headers).length > 0 ? { headers: cred.headers } : {}),
		};
		const models: Record<string, Record<string, unknown>> = {};
		for (const e of entries) {
			models[e.modelId] = { name: e.name };
		}
		providers[providerId] = {
			npm: opencodeNpmPackageForProtocol(protocol),
			name: first.providerName ?? providerId,
			...(Object.keys(options).length > 0 ? { options } : {}),
			models,
		};
	}

	if (Object.keys(providers).length === 0) return undefined;
	let baseConfig: Record<string, unknown> = {};
	const existing = process.env.OPENCODE_CONFIG_CONTENT?.trim();
	if (existing) {
		try {
			const parsed = JSON.parse(existing);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				baseConfig = parsed as Record<string, unknown>;
			}
		} catch {}
	}
	const existingProviders =
		baseConfig.provider && typeof baseConfig.provider === "object" && !Array.isArray(baseConfig.provider)
			? (baseConfig.provider as Record<string, unknown>)
			: {};
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			...baseConfig,
			provider: {
				...existingProviders,
				...providers,
			},
		}),
	};
}

export class OpenCodeAcpDriver extends AcpAgentDriver {
	readonly id = "opencode";
	readonly name = "OpenCode";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		nativeAskUser: false,
		supportsSubagents: true,
		mcpTransport: "http",
	};

	private readonly discoveryStore?: CliModelDiscoveryStore;
	private cachedModels: DriverModelInfo[] | null = null;
	private model = "default";
	private thinkingLevel = "medium";
	private thinkingLevelExplicit = false;

	constructor(
		cwd: string,
		private readonly options: OpenCodeAcpDriverOptions = {},
	) {
		super(cwd, options);
		if (options.dataDir) {
			this.discoveryStore = new CliModelDiscoveryStore(options.dataDir);
		}
	}

	protected override get acpLabel(): string {
		return "OpenCode ACP";
	}

	protected override get bridgeTaskToolToSubagent(): boolean {
		return true;
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("opencode", { executablePath: this.options.executablePath, cwd });
		const env = buildOpenCodeCustomConfigEnv(this.options.agentDir);
		return { file: launch.file, args: [...launch.args, "acp"], ...(env ? { env } : {}) };
	}

	private resolveModelId(modelId: string): string {
		if (!this.options.agentDir || !modelId || modelId === "default") return modelId;
		const custom = listCustomModelsFromConfig(this.options.agentDir, (entry) =>
			isModelProtocolSupportedByEngine("opencode", entry, entry.baseUrl),
		);
		const exact = custom.find((c) => `${c.providerId}/${c.modelId}` === modelId);
		if (exact) return `${exact.providerId}/${exact.modelId}`;
		const byBareId = custom.find((c) => c.modelId === modelId);
		if (byBareId) return `${byBareId.providerId}/${byBareId.modelId}`;
		return modelId;
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const hasExplicitModel = Boolean(this.model && this.model !== "default");
		if (hasExplicitModel) {
			const resolvedModel = this.resolveModelId(this.model);
			await this.trySetConfigOption(connection, sessionId, "model", resolvedModel);
			await this.trySetSessionModel(connection, sessionId, resolvedModel);
		}
		if (this.thinkingLevelExplicit && this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "thought_level", this.thinkingLevel);
		}
	}

	async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^opencode\//, "") || "default";
	}

	setThinkingLevel(level: string): void {
		this.thinkingLevel = OPENCODE_EFFORT_LEVELS.includes(level as (typeof OPENCODE_EFFORT_LEVELS)[number])
			? level
			: "medium";
		this.thinkingLevelExplicit = true;
	}

	getDefaultThinkingLevel(): string {
		return "medium";
	}

	getSupportedThinkingLevels(): string[] {
		return [...OPENCODE_EFFORT_LEVELS];
	}

	getDiscoveryState() {
		return this.discoveryStore?.getState("opencode");
	}

	private mergeCustomModels(base: DriverModelInfo[]): DriverModelInfo[] {
		if (!this.options.agentDir) return base;
		const custom = listCustomModelsFromConfig(this.options.agentDir, (entry) =>
			isModelProtocolSupportedByEngine("opencode", entry, entry.baseUrl),
		);
		if (custom.length === 0) return base;
		const merged = [...base];
		const seen = new Set(merged.map((m) => m.id));
		for (const c of custom) {
			const id = `${c.providerId}/${c.modelId}`;
			if (seen.has(id)) continue;
			seen.add(id);
			merged.push({
				id,
				name: c.name,
				provider: c.providerId,
				reasoning: c.reasoning,
				...(c.vision !== undefined ? { vision: c.vision } : {}),
				discoverySource: "override",
			});
		}
		return merged;
	}

	async listModels(forceRefresh = false): Promise<DriverModelInfo[]> {
		if (!forceRefresh && this.cachedModels) return this.mergeCustomModels(this.cachedModels);
		let parsed: DiscoveredCliModel[] | null = null;
		let probeError: string | undefined;
		try {
			const launch = resolveEngineCliLaunch("opencode", { executablePath: this.options.executablePath, cwd: this.cwd });
			const { stdout } = await execFileAsync(launch.file, [...launch.args, "models"], {
				cwd: this.cwd,
				timeout: 10_000,
			});
			const rows = parseOpenCodeModelsOutput(stdout);
			if (rows.length > 1) parsed = rows;
		} catch (err) {
			probeError = err instanceof Error ? err.message : String(err);
		}

		let finalModels: DiscoveredCliModel[];
		if (parsed) {
			finalModels = this.discoveryStore ? this.discoveryStore.recordSuccess("opencode", parsed).models : parsed;
		} else if (this.discoveryStore) {
			const state = probeError
				? this.discoveryStore.recordFailure("opencode", probeError)
				: this.discoveryStore.getState("opencode");
			finalModels = state.models.length > 0 ? state.models : parseOpenCodeModelsOutput("");
		} else {
			finalModels = parseOpenCodeModelsOutput("");
		}

		this.cachedModels = finalModels;
		return this.mergeCustomModels(finalModels);
	}
}
