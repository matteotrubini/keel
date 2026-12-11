import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import {
	isModelProtocolSupportedByEngine,
	listCustomModelsFromConfig,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { writeAtomic } from "../../atomic-file.js";
import { dshOverlayPatch, readDshOverlay } from "../../dsh-plugin-overlay.js";
import {
	AcpAgentDriver,
	AcpConnection,
	AcpRpcError,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";

const DSH_EFFORT_LEVELS = ["off", "low", "high", "max"] as const;

export interface DshAcpDriverOptions {
	executablePath?: string;
	agentDir?: string;
	dataDir?: string;
}

/** 探测本机 DSH (`dsh`) CLI 是否可用及版本号。 */
export async function probeDsh(
	executablePath?: string,
	refresh = false,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const result = await probeEngineCliVersion("dsh", executablePath, refresh);
	return result.available && result.version ? { ...result, version: result.version.replace(/^dsh\s+/i, "") } : result;
}

function normalizeDshModelId(rawValue: string): string {
	const trimmed = rawValue.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (
				Array.isArray(parsed) &&
				parsed.length === 2 &&
				typeof parsed[0] === "string" &&
				typeof parsed[1] === "string"
			) {
				return `${parsed[0]}/${parsed[1]}`;
			}
		} catch {}
	}
	return trimmed;
}

export function toDshConfigModelValue(modelId: string, rawValues?: ReadonlyMap<string, string>): string {
	const mapped = rawValues?.get(modelId);
	if (mapped) return mapped;
	const trimmed = modelId.trim();
	if (trimmed.startsWith("[")) return trimmed;
	const slash = trimmed.indexOf("/");
	if (slash > 0 && slash < trimmed.length - 1) {
		return JSON.stringify([trimmed.slice(0, slash), trimmed.slice(slash + 1)]);
	}
	return trimmed;
}

/**
 * 解析 `dsh acp` `session/new` 返回的 `configOptions` 中的模型列表。
 * `dsh acp` 通常以分组 select 返回，`value` 为 `["provider","model"]` JSON 字符串。
 */
export function parseDshAcpConfigModels(configOptions: unknown): {
	models: DiscoveredCliModel[];
	rawValues: Record<string, string>;
} {
	const models: DiscoveredCliModel[] = [
		{
			id: "default",
			name: "DSH config default",
			provider: "dsh",
			contextWindowSource: "unknown",
			discoverySource: "builtin",
		},
	];
	const rawValues: Record<string, string> = {};
	const seen = new Set<string>(["default"]);

	if (!Array.isArray(configOptions)) return { models, rawValues };
	const modelOpt = configOptions.find(
		(opt) => opt && typeof opt === "object" && ((opt as any).id === "model" || (opt as any).category === "model"),
	) as { options?: unknown[] } | undefined;
	if (!modelOpt || !Array.isArray(modelOpt.options)) return { models, rawValues };

	const pushLeaf = (rawValue: unknown, rawName: unknown, groupLabel?: string) => {
		if (typeof rawValue !== "string" || !rawValue.trim()) return;
		const id = normalizeDshModelId(rawValue);
		if (!id || seen.has(id)) return;
		seen.add(id);
		rawValues[id] = rawValue;
		const label = typeof rawName === "string" && rawName.trim() ? rawName.trim() : id;
		models.push({
			id,
			name: groupLabel && !label.includes(groupLabel) ? `${label} (${groupLabel})` : label,
			provider: "dsh",
			contextWindowSource: "unknown",
			discoverySource: "discovered",
		});
	};

	for (const entry of modelOpt.options) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		if (Array.isArray(rec.options)) {
			const groupLabel = typeof rec.name === "string" ? rec.name.trim() : undefined;
			for (const child of rec.options) {
				if (!child || typeof child !== "object") continue;
				const childRec = child as Record<string, unknown>;
				pushLeaf(childRec.value, childRec.name, groupLabel);
			}
		} else {
			pushLeaf(rec.value, rec.name);
		}
	}

	return { models, rawValues };
}

export function buildDshCustomProvidersPatch(agentDir?: string): {
	patch: Array<{ id: string; config: { providers: Record<string, Record<string, unknown>> } }>;
	env: Record<string, string>;
} | null {
	if (!agentDir) return null;
	const custom = listCustomModelsFromConfig(agentDir, (entry) =>
		isModelProtocolSupportedByEngine("dsh", entry, entry.baseUrl),
	);
	if (custom.length === 0) return null;

	const grouped = new Map<string, typeof custom>();
	for (const entry of custom) {
		const list = grouped.get(entry.providerId) ?? [];
		list.push(entry);
		grouped.set(entry.providerId, list);
	}

	const providers: Record<string, Record<string, unknown>> = {};
	const env: Record<string, string> = {};
	let keyIdx = 0;

	for (const [providerId, entries] of grouped) {
		const cred = resolveProviderCredential(agentDir, providerId);
		const first = entries[0];
		const baseURL = cred.baseUrl ?? first.baseUrl;
		const api = resolveModelProtocol(cred.api ?? first.api, providerId, first.modelId);
		const profile: Record<string, unknown> = {
			displayName: first.providerName ?? providerId,
			api,
			...(baseURL ? { baseURL } : {}),
			...(cred.headers && Object.keys(cred.headers).length > 0 ? { headers: cred.headers } : {}),
			models: entries.map((e) => ({
				id: e.modelId,
				name: e.name,
			})),
		};
		if (cred.apiKey) {
			const envVar = `KEEL_DSH_API_KEY_${keyIdx++}`;
			env[envVar] = cred.apiKey;
			profile.apiKeyEnv = envVar;
		}
		providers[providerId] = profile;
	}

	if (Object.keys(providers).length === 0) return null;
	return {
		patch: [{ id: "llm-pi-ai", config: { providers } }],
		env,
	};
}

export class DshAcpDriver extends AcpAgentDriver {
	readonly id = "dsh";
	readonly name = "DSH";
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
	private readonly rawModelValues = new Map<string, string>();
	private patchDir: string | null = null;
	private model = "default";
	private thinkingLevel = "high";
	private thinkingLevelExplicit = false;

	constructor(
		cwd: string,
		private readonly options: DshAcpDriverOptions = {},
	) {
		super(cwd, options);
		if (options.dataDir) {
			this.discoveryStore = new CliModelDiscoveryStore(options.dataDir);
		}
	}

	protected override get acpLabel(): string {
		return "DSH ACP";
	}

	protected override getCurrentModel(): string {
		return this.model;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("dsh", { executablePath: this.options.executablePath, cwd });
		const args = [...launch.args, "acp"];
		const env: Record<string, string> = {};
		if (this.options.agentDir) {
			const dsKey =
				resolveProviderCredential(this.options.agentDir, "deepseek-official").apiKey ??
				resolveProviderCredential(this.options.agentDir, "deepseek").apiKey;
			if (dsKey) env.DEEPSEEK_API_KEY = dsKey;
		}
		const customPatch = buildDshCustomProvidersPatch(this.options.agentDir);
		if (customPatch) {
			const patchFile = join(this.ensurePatchDir(), "providers.json");
			writeFileSync(patchFile, JSON.stringify(customPatch.patch), { encoding: "utf8", mode: 0o600 });
			args.push("--patch", patchFile);
			Object.assign(env, customPatch.env);
		}
		return Object.keys(env).length > 0 ? { file: launch.file, args, env } : { file: launch.file, args };
	}

	private ensurePatchDir(): string {
		if (!this.patchDir) this.patchDir = mkdtempSync(join(tmpdir(), "keel-dsh-patch-"));
		return this.patchDir;
	}

	/**
	 * 插件行覆盖层是**我们自己的**一层（`<dataDir>/dsh/overlay.json`，由 `engine_plugin` 工具写）。
	 * 它排在最后一层，所以开关以我们为准；用户 `~/.dsh` 里的 patch 文件一个字都不改。
	 * 读覆盖层要 IO，所以走 async 启动钩子，而不是在 `resolveLaunch` 里同步读盘。
	 */
	protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
		const base = this.resolveLaunch(cwd);
		if (!this.options.dataDir) return base;
		const patch = dshOverlayPatch(await readDshOverlay(this.options.dataDir));
		if (patch.length === 0) return base;
		const file = join(this.ensurePatchDir(), "overlay.json");
		await writeAtomic(file, JSON.stringify(patch, null, 2) + "\n");
		return { ...base, args: [...base.args, "--patch", file] };
	}

	private hasDeepSeekCredential(): boolean {
		if (process.env.DEEPSEEK_API_KEY?.trim()) return true;
		if (!this.options.agentDir) return false;
		return Boolean(
			resolveProviderCredential(this.options.agentDir, "deepseek-official").apiKey ??
			resolveProviderCredential(this.options.agentDir, "deepseek").apiKey,
		);
	}

	private getCustomModels(): ReturnType<typeof listCustomModelsFromConfig> {
		if (!this.options.agentDir) return [];
		return listCustomModelsFromConfig(this.options.agentDir, (entry) =>
			isModelProtocolSupportedByEngine("dsh", entry, entry.baseUrl),
		);
	}

	private resolveConfigModelValue(modelId: string): string {
		const mapped = this.rawModelValues.get(modelId);
		if (mapped) return mapped;
		const custom = this.getCustomModels();
		const exact = custom.find((c) => `${c.providerId}/${c.modelId}` === modelId);
		if (exact) return JSON.stringify([exact.providerId, exact.modelId]);
		const byBareId = custom.find((c) => c.modelId === modelId);
		if (byBareId) return JSON.stringify([byBareId.providerId, byBareId.modelId]);
		return toDshConfigModelValue(modelId, this.rawModelValues);
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const noDeepSeekKey = !this.hasDeepSeekCredential();
		const fallbackCustom = noDeepSeekKey ? this.getCustomModels()[0] : undefined;
		if (fallbackCustom && (!this.model || this.model === "default" || this.model.startsWith("deepseek-official/"))) {
			// When no DeepSeek API key is available, route default / unauthenticated deepseek-official to the first global model.
			await this.trySetConfigOption(
				connection,
				sessionId,
				"model",
				JSON.stringify([fallbackCustom.providerId, fallbackCustom.modelId]),
			);
		} else if (this.model && this.model !== "default") {
			const configValue = this.resolveConfigModelValue(this.model);
			await this.trySetConfigOption(connection, sessionId, "model", configValue);
		}
		// `dsh acp` resets `reasoning_effort` when `model` changes, so apply effort after model.
		if (this.thinkingLevelExplicit && this.thinkingLevel) {
			await this.trySetConfigOption(connection, sessionId, "reasoning_effort", this.thinkingLevel);
		}
	}

	async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^dsh\//, "") || "default";
	}

	setThinkingLevel(level: string): void {
		this.thinkingLevel = DSH_EFFORT_LEVELS.includes(level as (typeof DSH_EFFORT_LEVELS)[number]) ? level : "high";
		this.thinkingLevelExplicit = true;
	}

	getDefaultThinkingLevel(): string {
		return "high";
	}

	getSupportedThinkingLevels(): string[] {
		return [...DSH_EFFORT_LEVELS];
	}

	getDiscoveryState() {
		return this.discoveryStore?.getState("dsh");
	}

	private mergeCustomModels(base: DriverModelInfo[]): DriverModelInfo[] {
		const custom = this.getCustomModels();
		if (custom.length === 0) return base;
		const hideUnconfiguredDeepSeek = !this.hasDeepSeekCredential();
		const merged = hideUnconfiguredDeepSeek ? base.filter((m) => !m.id.startsWith("deepseek-official/")) : [...base];
		const seen = new Set(merged.map((m) => m.id));
		for (const c of custom) {
			const id = `${c.providerId}/${c.modelId}`;
			if (seen.has(id)) continue;
			seen.add(id);
			this.rawModelValues.set(id, JSON.stringify([c.providerId, c.modelId]));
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
			const launch = this.resolveLaunch(this.cwd);
			const spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd: this.cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
			const connection = new AcpConnection(
				spawned.child,
				spawned,
				this.acpLabel,
				() => {},
				async (request) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} request during model probe: ${request.method}`, -32601);
				},
			);
			try {
				await connection.initialize(this.getInitializeOptions());
				const sessionResult = await connection.request<{ sessionId?: string; configOptions?: unknown }>(
					"session/new",
					{ cwd: this.cwd, mcpServers: [] },
					10_000,
				);
				const { models, rawValues } = parseDshAcpConfigModels(sessionResult?.configOptions);
				for (const [id, raw] of Object.entries(rawValues)) {
					this.rawModelValues.set(id, raw);
				}
				if (models.length > 1) parsed = models;
				if (typeof sessionResult?.sessionId === "string" && sessionResult.sessionId) {
					await connection.request("session/close", { sessionId: sessionResult.sessionId }, 2_000).catch(() => {});
				}
			} finally {
				// 探测完必须收掉子进程：`close()` 只拒 pending、清缓冲，不发 kill，
				// 用它会每次列模型都留一个常驻 `dsh acp`（`stop()` 是唯一收场出口）。
				await connection.stop();
			}
		} catch (err) {
			probeError = err instanceof Error ? err.message : String(err);
		}

		let finalModels: DiscoveredCliModel[];
		if (parsed) {
			finalModels = this.discoveryStore ? this.discoveryStore.recordSuccess("dsh", parsed).models : parsed;
		} else if (this.discoveryStore) {
			const state = probeError
				? this.discoveryStore.recordFailure("dsh", probeError)
				: this.discoveryStore.getState("dsh");
			finalModels = state.models.length > 0 ? state.models : parseDshAcpConfigModels(undefined).models;
		} else {
			finalModels = parseDshAcpConfigModels(undefined).models;
		}

		this.cachedModels = finalModels;
		return this.mergeCustomModels(finalModels);
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		if (this.patchDir) {
			try {
				rmSync(this.patchDir, { recursive: true, force: true });
			} catch {}
			this.patchDir = null;
		}
	}
}
