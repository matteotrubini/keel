import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import {
	AcpAgentDriver,
	ensureAcpAdapterLaunch,
	hasAcpAdapterAvailable,
	resolveAcpAdapterLaunch,
	type AcpConnection,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";
import {
	isProtocolSupportedByEngine,
	readModelsJson,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";
import { startModelRewriteProxy, type ModelRewriteProxy } from "../acp/model-rewrite-proxy.js";
import { CodexDriver, type CodexDriverOptions } from "./codex.js";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

const CODEX_ACP_CANDIDATES = ["codex-acp"] as const;
const CODEX_ACP_INSTALL_PACKAGE = "@agentclientprotocol/codex-acp";
const CODEX_ACP_PACKAGES = [CODEX_ACP_INSTALL_PACKAGE, "@zed-industries/codex-acp"] as const;
const CODEX_ACP_INSTALL_HINT = `npm i -g ${CODEX_ACP_INSTALL_PACKAGE}`;

export interface CodexAcpDriverOptions extends CodexDriverOptions {
	/** Explicit path to the Codex ACP adapter binary (`codex-acp`). */
	acpExecutablePath?: string;
	/** Automatically install `@agentclientprotocol/codex-acp` via `npm i -g` when missing (default: true). */
	autoInstall?: boolean;
}

export function hasCodexAcpAdapter(options: { executablePath?: string; cwd?: string } = {}): boolean {
	return hasAcpAdapterAvailable({
		label: "Codex ACP",
		candidates: CODEX_ACP_CANDIDATES,
		packageNames: CODEX_ACP_PACKAGES,
		executablePath: options.executablePath,
		cwd: options.cwd,
		installHint: CODEX_ACP_INSTALL_HINT,
	});
}

export class CodexAcpDriver extends AcpAgentDriver {
	readonly id = "codex";
	readonly name = "Codex";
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

	private readonly catalog: CodexDriver;
	private model = "default";
	private thinkingLevel = "medium";
	private activeProxy: ModelRewriteProxy | null = null;

	constructor(
		cwd: string,
		private readonly options: CodexAcpDriverOptions = {},
	) {
		super(cwd, options);
		this.catalog = new CodexDriver(cwd, options);
	}

	protected override get acpLabel(): string {
		return "Codex ACP";
	}

	/**
	 * codex-acp 的 `toTokenCount()` 已把 `cachedInputTokens` + `cacheWriteInputTokens` 从
	 * `inputTokens` 里扣掉，再减一次会重复扣缓存。
	 */
	protected override get acpUsageInputIncludesCache(): boolean {
		return false;
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	private adapterOptions(cwd: string) {
		return {
			label: this.acpLabel,
			candidates: CODEX_ACP_CANDIDATES,
			packageNames: CODEX_ACP_PACKAGES,
			executablePath: this.options.acpExecutablePath ?? this.options.executablePath,
			cwd,
			installPackage: CODEX_ACP_INSTALL_PACKAGE,
			autoInstall: this.options.autoInstall,
			installHint: CODEX_ACP_INSTALL_HINT,
		};
	}

	private resolveCustomProvider(): {
		providerId: string;
		targetModel: string;
		baseUrl: string;
		headers: Record<string, string>;
		apiKey?: string;
	} | null {
		if (!this.model || this.model === "default" || !this.model.includes("/")) return null;
		const slash = this.model.indexOf("/");
		const providerId = this.model.slice(0, slash);
		const targetModel = this.model.slice(slash + 1);
		if (!providerId || providerId === "codex") return null;
		const cred = this.options.agentDir ? resolveProviderCredential(this.options.agentDir, providerId) : { providerId };
		const providerRow = this.options.agentDir ? readModelsJson(this.options.agentDir).providers[providerId] : undefined;
		const api = typeof providerRow?.api === "string" ? providerRow.api : undefined;
		const protocol = resolveModelProtocol(api, providerId, targetModel);
		if (!isProtocolSupportedByEngine("codex", api, providerId, targetModel)) {
			throw new Error(
				`Codex ACP only supports openai-responses models (${this.model} uses ${protocol}). Switch to an openai-responses model or "default".`,
			);
		}
		const headers: Record<string, string> = { ...(cred.headers ?? {}) };
		if (cred.apiKey && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
			headers.Authorization = `Bearer ${cred.apiKey}`;
		}
		return {
			providerId,
			targetModel,
			baseUrl: cred.baseUrl || DEFAULT_OPENAI_BASE_URL,
			headers,
			...(cred.apiKey ? { apiKey: cred.apiKey } : {}),
		};
	}

	private buildEnv(): Record<string, string | undefined> | undefined {
		const custom = this.resolveCustomProvider();
		if (!custom?.apiKey) return undefined;
		return { OPENAI_API_KEY: custom.apiKey };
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

	protected override async beforeSessionOpen(
		connection: AcpConnection,
		_initResult: AcpInitializeResult,
	): Promise<void> {
		const custom = this.resolveCustomProvider();
		if (!custom) return;
		if (this.activeProxy) {
			await this.activeProxy.close();
			this.activeProxy = null;
		}
		// codex-acp rejects arbitrary non-OpenAI model IDs in session/set_model.
		// Route through an ephemeral loopback proxy that rewrites `body.model` to the
		// user's real custom model while letting codex-acp keep its accepted model slot.
		const proxy = await startModelRewriteProxy({
			upstreamBaseUrl: custom.baseUrl,
			targetModel: custom.targetModel,
			headers: custom.headers,
		});
		this.activeProxy = proxy;
		await connection.request(
			"authenticate",
			{
				methodId: "gateway",
				_meta: {
					gateway: {
						baseUrl: proxy.baseUrl,
						headers: custom.headers,
						providerName: custom.providerId,
					},
				},
			},
			15_000,
		);
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const custom = this.resolveCustomProvider();
		// When routed through the model-rewrite proxy, let codex-acp keep its valid
		// built-in model slot; the proxy rewrites `body.model` to `custom.targetModel`.
		if (!custom) {
			const targetModel = this.model.replace(/^codex\//, "");
			if (targetModel && targetModel !== "default") {
				let modelSet = false;
				try {
					await this.trySetSessionModel(connection, sessionId, targetModel);
					modelSet = true;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (/modelId\[effort\]/i.test(msg)) {
						const effort = this.thinkingLevel || "medium";
						await this.trySetSessionModel(connection, sessionId, `${targetModel}[${effort}]`).catch(() => undefined);
						modelSet = true;
					} else {
						throw err;
					}
				}
				await this.trySetConfigOption(connection, sessionId, "model", targetModel).catch(() => {
					if (!modelSet) throw new Error(`Failed to select model: ${targetModel}`);
				});
			}
		}
		if (this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "reasoning_effort", this.thinkingLevel);
		}
	}

	protected override async afterRunCleanup(): Promise<void> {
		if (this.activeProxy) {
			const proxy = this.activeProxy;
			this.activeProxy = null;
			await proxy.close();
		}
	}

	override async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^codex\//, "");
		await this.catalog.setModel(modelId);
		const supported = this.catalog.getSupportedThinkingLevels(modelId);
		if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
			this.thinkingLevel = this.catalog.getDefaultThinkingLevel(modelId);
		}
	}

	override setThinkingLevel(level: string): void {
		const supported = this.catalog.getSupportedThinkingLevels(this.model);
		this.thinkingLevel = supported.includes(level) ? level : this.catalog.getDefaultThinkingLevel(this.model);
		this.catalog.setThinkingLevel(this.thinkingLevel);
	}

	getDefaultThinkingLevel(modelId?: string): string {
		return this.catalog.getDefaultThinkingLevel(modelId);
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		return this.catalog.getSupportedThinkingLevels(modelId);
	}

	getDiscoveryState() {
		return this.catalog.getDiscoveryState();
	}

	override async listModels(): Promise<DriverModelInfo[]> {
		return this.catalog.listModels();
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		await this.afterRunCleanup();
		await this.catalog.dispose();
	}
}
