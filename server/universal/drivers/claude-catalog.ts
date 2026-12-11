/**
 * Claude 引擎的「目录」单源：模型表 / 模型 id 解析 / 权限模式 / 思考档 / 技能 / spawn 环境。
 *
 * 为什么单独一层：这些事实原来住在 CLI 传输（`ClaudeCodeDriver`）里，ACP 驱动为了拿到它们
 * 不得不 `new` 一台永远不会跑的 CLI 驱动，于是同一份设置长出两份可变状态（驱动里的 model /
 * thinking 与目录里的副本，靠手写同步）。那条传输已随「一代 = 一个对话」的收口删除，
 * 目录只放只读事实 + 一个进程级权限模式。
 *
 * 边界：不发 RPC、不 spawn、不持有会话与流式状态。`setClaudePermissionMode` 写的是**进程级
 * 全局**（与设置面板「单一全局设置」对齐），不按会话隔离。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
	anthropicBaseUrlFromOpenAi,
	isModelProtocolSupportedByEngine,
	listCustomModelsFromConfig,
	resolveModelProtocol,
	resolveProviderCredential,
} from "../../model-resolver.js";
import { probeEngineCliVersion } from "../../engine-cli.js";
import { discoverDiskSkills } from "../../skill-discovery.js";

export interface ClaudeCatalogOptions {
	agentDir?: string;
	/** ACP 驱动的斜杠命令缓存 / 数据目录；目录本身不读它，只透传。 */
	dataDir?: string;
	/** Creation-time model id (normalized by `resolveClaudeModelId`). */
	defaultModel?: string;
}

/** `default` = 不传 `--model` / 不设 `ANTHROPIC_MODEL`，跟随用户自己的 Claude Code 配置。 */
export const CLAUDE_CODE_MODELS: ReadonlyArray<{ id: string; name: string }> = [
	{ id: "default", name: "Default (Claude Code config)" },
	{ id: "opus", name: "Opus (latest)" },
	{ id: "sonnet", name: "Sonnet (latest)" },
	{ id: "haiku", name: "Haiku (latest)" },
];

/** Older builds defaulted to retired Claude 3.x ids; those now fail every turn, so map them to `default`. */
export function normalizeClaudeModelId(modelId: string): string {
	const prefixed = modelId.startsWith("claude-code/");
	const bare = prefixed ? modelId.slice("claude-code/".length) : modelId;
	if (!bare.startsWith("claude-3-")) return modelId;
	return prefixed ? "claude-code/default" : "default";
}

export interface ClaudeModelTarget {
	/** Model id without the built-in namespace prefix. */
	model: string;
	/** External provider from `<provider>/<model>`; `null` for CLI-resolved aliases. */
	provider: string | null;
}

/**
 * 拆开 `<provider>/<model>`。`claude-code/` 是内置命名空间（模型列表的 canonical 前缀），
 * 不是服务商——**两条传输（CLI / ACP）都用这一份**，别再各自 index-of-slash。
 */
export function splitClaudeModelId(modelId: string): ClaudeModelTarget {
	const slash = modelId.indexOf("/");
	if (slash < 0) return { model: modelId, provider: null };
	const provider = modelId.slice(0, slash);
	return {
		model: modelId.slice(slash + 1),
		provider: provider && provider !== "claude-code" ? provider : null,
	};
}

export function resolveClaudeModelId(defaultModel?: string): string {
	return normalizeClaudeModelId(defaultModel ?? "default");
}

export function resolveClaudeAgentDir(agentDir?: string): string {
	return agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** Claude API per-image limit; larger images are passed as files the engine reads itself. */
export const CLAUDE_MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Legal values of Claude Code's `--permission-mode` (there is no "default"). */
export const CLAUDE_PERMISSION_MODES = [
	"acceptEdits",
	"auto",
	"manual",
	"dontAsk",
	"plan",
	"bypassPermissions",
] as const;

export const CLAUDE_THINKING_LEVELS: readonly string[] = ["off", "low", "medium", "high", "xhigh", "max"];

/**
 * Default mode. Stays `bypassPermissions` on purpose: that is what the engine did before the
 * permission bridge existed (`--dangerously-skip-permissions`), and anything else would turn
 * "prompt for a tool" into "deny it" wherever nobody can answer — durable/background runs,
 * scheduler/plugin-driven conversations, subagents — i.e. the same hang this bridge fixes,
 * only silent. A prompting mode is opt-in (composer chip or env).
 *
 * Env: `KEEL_CLAUDE_PERMISSION_MODE`（本函数之上的兜底）/ `KEEL_CLAUDE_PERMISSION_PROMPTS`
 * （`host` = 交宿主审批，`none` = 直接拒）。
 */
const DEFAULT_PERMISSION_MODE = "bypassPermissions";

let permissionModeOverride: string | null = null;

/** Set by the UI setting (process-wide, which matches the single global setting). */
export function setClaudePermissionMode(mode: string | null): void {
	permissionModeOverride = mode;
}

export const CLAUDE_PERMISSION_MODE_OPTIONS = [...CLAUDE_PERMISSION_MODES];

/** Current effective mode (UI override > env > default). */
export function currentClaudePermissionMode(): string {
	const raw = (permissionModeOverride ?? process.env.KEEL_CLAUDE_PERMISSION_MODE ?? DEFAULT_PERMISSION_MODE).trim();
	return (CLAUDE_PERMISSION_MODES as readonly string[]).includes(raw) ? raw : DEFAULT_PERMISSION_MODE;
}

/** CLI aliases + the compatible providers from `models.json`. */
export async function listClaudeModels(agentDir: string): Promise<Array<{ id: string; name: string }>> {
	const official = [...CLAUDE_CODE_MODELS];
	if (!agentDir) return official;

	const custom = listCustomModelsFromConfig(agentDir, (entry) => {
		// 回环网关（Magpie 等）单端口做协议转换：OpenAI 条目按 claude-gateway 收进来；
		// 非回环严格只认 anthropic-messages。
		const nativeAnthropic = resolveModelProtocol(entry.api, entry.providerId, entry.modelId) === "anthropic-messages";
		return isModelProtocolSupportedByEngine(nativeAnthropic ? "claude" : "claude-gateway", entry, entry.baseUrl);
	});
	const customRows = custom.map((c) => ({
		id: `${c.providerId}/${c.modelId}`,
		name: c.name,
	}));

	return [...official, ...customRows];
}

export async function discoverClaudeSkills(options: {
	cwd: string;
	agentDir: string;
}): Promise<Array<{ name: string; description: string; filePath?: string }>> {
	const skills = discoverDiskSkills({ cwd: options.cwd, agentDir: options.agentDir });
	return skills.map((s) => ({
		name: s.name,
		description: s.description,
		filePath: s.filePath,
	}));
}

/**
 * Spawn environment for the Claude CLI / its ACP adapter.
 *
 * 外部服务商模型（`<provider>/<model>`）只能靠 `ANTHROPIC_BASE_URL` + 密钥把 CLI 指到网关；
 * `provider` 为 `null` 时只加 `NO_COLOR`（认证与地址沿用用户自己的 Claude Code 配置）。
 */
export function buildClaudeSpawnEnv(options: { agentDir: string; provider: string | null }): NodeJS.ProcessEnv {
	const spawnEnv: NodeJS.ProcessEnv = {
		...process.env,
		NO_COLOR: "1",
	};
	if (!options.provider) return spawnEnv;

	const cred = options.agentDir
		? resolveProviderCredential(options.agentDir, options.provider)
		: { providerId: options.provider };

	if (cred.baseUrl) {
		spawnEnv.ANTHROPIC_BASE_URL = anthropicBaseUrlFromOpenAi(cred.baseUrl);
	}
	if (cred.apiKey) {
		spawnEnv.ANTHROPIC_API_KEY = cred.apiKey;
	}
	if (cred.headers) {
		for (const [hk, hv] of Object.entries(cred.headers)) {
			if (hk.toLowerCase() === "authorization" && hv) {
				spawnEnv.ANTHROPIC_AUTH_TOKEN = hv.replace(/^Bearer\s+/i, "");
			}
		}
	}

	return spawnEnv;
}

/**
 * 本机 `claude` CLI 是否可用：ACP 适配器（`claude-agent-acp`）跑的正是它，
 * 缺了要在「选引擎 / 热切换」时当场说清楚，而不是等第一次开题才失败。
 */
export async function probeClaudeCode(executablePath?: string): Promise<{
	installed: boolean;
	version?: string;
	error?: string;
}> {
	const { available, ...result } = await probeEngineCliVersion("claude", executablePath);
	return { installed: available, ...result };
}
