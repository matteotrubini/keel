import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentCapabilities, DriverModelInfo } from "../driver-base.js";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import { CliModelDiscoveryStore, type DiscoveredCliModel } from "../cli-model-discovery.js";
import {
	AcpAgentDriver,
	ensureAcpAdapterLaunch,
	hasAcpAdapterAvailable,
	resolveAcpAdapterLaunch,
	type AcpConnection,
	type AcpInitializeResult,
	type AcpLaunchSpec,
} from "../acp/index.js";

const execFileAsync = promisify(execFile);

/** ACP 适配器（第三方包 `pi-acp`）：把 `pi --mode rpc` 桥成 ACP。 */
export const PI_ACP_PACKAGE = "pi-acp";
const PI_ACP_CANDIDATES = ["pi-acp"] as const;
const PI_ACP_INSTALL_HINT = `npm i -g ${PI_ACP_PACKAGE}`;

/**
 * pi 的思考档位：`pi-acp` 把它映射成 ACP `modes`（`session/set_mode`），**没有 `off`**。
 * 这里与适配器广告的 modes 保持一致，别声明一个发过去只会被 `-32602` 丢掉的档位。
 */
const PI_ACP_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface PiAcpDriverOptions {
	/** 显式指定 ACP 适配器可执行文件（`pi-acp`）。 */
	acpExecutablePath?: string;
	/** 适配器缺失时自动 `npm i -g pi-acp`（默认 true）。 */
	autoInstall?: boolean;
	/** pi 的 agent 目录（`mcp.json` / `auth.json` / `models.json` 都在这里）。 */
	agentDir?: string;
	dataDir?: string;
	/** 显式指定 `pi` 可执行文件（缺省交给 `pi-acp` 自己找 PATH 上的 `pi`）。 */
	piExecutablePath?: string;
	defaultModel?: string;
	extraArgs?: string[];
}

function adapterOptions(cwd: string, options: PiAcpDriverOptions) {
	return {
		label: "Pi ACP",
		candidates: PI_ACP_CANDIDATES,
		packageNames: [PI_ACP_PACKAGE],
		executablePath: options.acpExecutablePath,
		args: options.extraArgs ?? [],
		cwd,
		installPackage: PI_ACP_PACKAGE,
		autoInstall: options.autoInstall,
		installHint: PI_ACP_INSTALL_HINT,
	};
}

export function hasPiAcpAdapter(options: { executablePath?: string; cwd?: string } = {}): boolean {
	return hasAcpAdapterAvailable({
		label: "Pi ACP",
		candidates: PI_ACP_CANDIDATES,
		packageNames: [PI_ACP_PACKAGE],
		executablePath: options.executablePath,
		cwd: options.cwd,
		installHint: PI_ACP_INSTALL_HINT,
	});
}

/**
 * 解析 `pi --list-models` 的输出（表头 + 每行 `provider  model  context  max-out  thinking  images`）。
 * 模型 id 与 `pi-acp` 的 `session/set_model` 同口径：`<provider>/<model>`。
 */
export function parsePiListModelsOutput(stdout: string): DiscoveredCliModel[] {
	const models: DiscoveredCliModel[] = [];
	const seen = new Set<string>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
		if (!line.trim()) continue;
		if (/^provider\s+model\b/i.test(line)) continue;
		const [provider, model, , , thinking, images] = line.trim().split(/\s{2,}|\t+/);
		if (!provider || !model) continue;
		const id = `${provider}/${model}`;
		if (seen.has(id)) continue;
		seen.add(id);
		models.push({
			id,
			name: id,
			provider,
			reasoning: /^yes$/i.test(thinking ?? ""),
			vision: /^yes$/i.test(images ?? ""),
			contextWindowSource: "unknown",
			discoverySource: "discovered",
		});
	}
	return models;
}

/** 探测本机 `pi-acp` 适配器与它背后的 `pi` CLI。 */
export async function probePiAcp(
	options: { executablePath?: string; cwd?: string } = {},
): Promise<{ available: boolean; version?: string; error?: string }> {
	if (!hasPiAcpAdapter(options)) {
		return { available: false, error: `pi-acp not found (install: ${PI_ACP_INSTALL_HINT})` };
	}
	try {
		const launch = resolveEngineCliLaunch("pi", { cwd: options.cwd });
		const { stdout } = await execFileAsync(launch.file, [...launch.args, "--version"], {
			cwd: options.cwd ?? process.cwd(),
			timeout: 15_000,
		});
		const version = stdout.trim().split(/\r?\n/)[0]?.trim();
		return version ? { available: true, version } : { available: true };
	} catch (error) {
		return { available: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * 独立的 pi ACP 引擎（`id: "pi-acp"`）：跑的是**真的 pi CLI**（`pi-acp` → `pi --mode rpc`），
 * 与内置 `pi` 引擎（宿主内 SDK）互不影响、互不共享运行态。
 *
 * MCP 走 pi 自己的 `mcp.json`：`pi-acp` 不实现 ACP 的 `mcpServers`（`mcpCapabilities.http/sse`
 * 都是 false，参数只存不用），所以本驱动**不**声明 `mcpTransport: "http"`，也不会把宿主内部
 * MCP 端口塞进 `session/new`。`mcp.json` 是同一个文件（`PI_CODING_AGENT_DIR` 已对齐宿主
 * agentDir），服务器由 pi 内置 MCP 扩展连接 —— 这正是「纯 pi 环境」该有的样子。
 */
export class PiAcpDriver extends AcpAgentDriver {
	readonly id = "pi-acp";
	readonly name = "Pi ACP";
	readonly capabilities: AgentCapabilities = {
		// `pi-acp` 的 initialize 只广告 `sessionCapabilities: {list, delete}`（没有 fork），
		// 历史编辑也没有对应 ACP 通道。
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		// 适配器不实现 `session/request_permission` 与 elicitation：工具审批在 pi 自己那边。
		supportsAskUser: false,
		nativeAskUser: false,
		supportsSubagents: false,
		// 见类注释：MCP 由 pi 内置扩展读 `mcp.json`，不走 ACP。
		mcpTransport: "none",
		systemPromptChannel: "turn-prefix",
	};

	private readonly discoveryStore?: CliModelDiscoveryStore;
	private cachedModels: DriverModelInfo[] | null = null;
	private model: string;
	private thinkingLevel = "medium";

	constructor(
		cwd: string,
		private readonly options: PiAcpDriverOptions = {},
	) {
		super(cwd, options);
		if (options.dataDir) this.discoveryStore = new CliModelDiscoveryStore(options.dataDir);
		this.model = options.defaultModel?.trim() || "default";
	}

	protected override get acpLabel(): string {
		return "Pi ACP";
	}

	/**
	 * 不发 `mcpServers`：`pi-acp` 把参数存下来就完了（`initialize` 里
	 * `mcpCapabilities.http/sse` 都是 false），真正的 MCP 连接由 pi 内置扩展读 `mcp.json` 完成。
	 * 传了只会让人以为「宿主给的服务器生效了」。
	 */
	protected override getMcpServers(): [] {
		return [];
	}

	protected override getCurrentModel(): string {
		return this.model === "default" ? "" : this.model;
	}

	/**
	 * 适配器进程的环境：`PI_CODING_AGENT_DIR` 必须与宿主 agentDir 对齐，否则 pi 会去读
	 * `~/.pi/agent` 的 `mcp.json` / 凭据 / 模型表，跟界面里看到的不是同一份。
	 */
	private buildEnv(): Record<string, string | undefined> | undefined {
		const env: Record<string, string | undefined> = {};
		if (this.options.agentDir) env.PI_CODING_AGENT_DIR = this.options.agentDir;
		if (this.options.piExecutablePath) env.PI_ACP_PI_COMMAND = this.options.piExecutablePath;
		return Object.keys(env).length > 0 ? env : undefined;
	}

	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveAcpAdapterLaunch(adapterOptions(cwd, this.options));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
		const launch = await ensureAcpAdapterLaunch(adapterOptions(cwd, this.options));
		const env = this.buildEnv();
		return { file: launch.file, args: launch.args, ...(env ? { env } : {}) };
	}

	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		if (this.model && this.model !== "default") {
			await this.trySetSessionModel(connection, sessionId, this.model);
			await this.trySetConfigOption(connection, sessionId, "model", this.model);
		}
		if (this.thinkingLevel) await this.trySetSessionMode(connection, sessionId, this.thinkingLevel);
	}

	/**
	 * 只记意图，落点在 `configureSession`：每轮开题前都会重新发一次 `session/set_model` / `session/set_mode`，
	 * 所以空闲时（没有在跑的回合）没有必要为了一次模型切换多开一次 RPC。与 `opencode` 同一口径。
	 */
	override async setModel(modelId: string): Promise<void> {
		this.model = modelId.replace(/^pi-acp\//, "") || "default";
	}

	override setThinkingLevel(level: string): void {
		const supported = this.getSupportedThinkingLevels();
		this.thinkingLevel = supported.includes(level) ? level : "medium";
	}

	getDefaultThinkingLevel(): string {
		return "medium";
	}

	override getSupportedThinkingLevels(): string[] {
		return [...PI_ACP_THINKING_LEVELS];
	}

	getDiscoveryState() {
		return this.discoveryStore?.getState("pi-acp");
	}

	async listModels(forceRefresh = false): Promise<DriverModelInfo[]> {
		if (!forceRefresh && this.cachedModels) return this.cachedModels;
		let parsed: DiscoveredCliModel[] | null = null;
		let probeError: string | undefined;
		try {
			const launch = resolveEngineCliLaunch("pi", { cwd: this.cwd });
			const { stdout } = await execFileAsync(launch.file, [...launch.args, "--list-models"], {
				cwd: this.cwd,
				timeout: 15_000,
			});
			const rows = parsePiListModelsOutput(stdout);
			if (rows.length > 0) parsed = rows;
		} catch (error) {
			probeError = error instanceof Error ? error.message : String(error);
		}
		let models: DiscoveredCliModel[];
		if (parsed) {
			models = this.discoveryStore ? this.discoveryStore.recordSuccess("pi-acp", parsed).models : parsed;
		} else if (this.discoveryStore) {
			const state = probeError
				? this.discoveryStore.recordFailure("pi-acp", probeError)
				: this.discoveryStore.getState("pi-acp");
			models = state.models;
		} else {
			models = [];
		}
		this.cachedModels = models;
		return models;
	}
}
