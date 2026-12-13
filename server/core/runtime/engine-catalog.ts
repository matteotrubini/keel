export const ENGINE_CATALOG = {
	pi: {
		id: "pi",
		name: "Pi",
		packageName: "@earendil-works/pi-coding-agent",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @earendil-works/pi-coding-agent",
		cliCommand: "pi",
		cliModelArgs: "provider-model",
		cliRequiresArgs: false,
	},
	/**
	 * 独立的 pi ACP 引擎：跑的是真的 `pi` CLI（经第三方适配器 `pi-acp` 桥成 ACP），
	 * 与内置 `pi` 引擎（宿主内 SDK）互不影响。`cliCommand: null` —— 它不是一个给用户直接开的
	 * 原生 CLI（`pi` 自己已经在列表里了），`pi-acp` 只是适配器。
	 */
	"pi-acp": {
		id: "pi-acp",
		name: "Pi ACP",
		packageName: "pi-acp",
		cliPackageName: null,
		acpPackageName: "pi-acp",
		installCommand: "npm i -g pi-acp",
		cliCommand: null,
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
	claude: {
		id: "claude",
		name: "Claude Code",
		packageName: "@anthropic-ai/claude-code",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/claude-agent-acp",
		installCommand: "npm i -g @anthropic-ai/claude-code",
		cliCommand: "claude",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	codex: {
		id: "codex",
		name: "Codex",
		packageName: "@openai/codex",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/codex-acp",
		installCommand: "npm i -g @openai/codex",
		cliCommand: "codex",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	agy: {
		id: "agy",
		name: "Antigravity",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "https://antigravity.google/docs/getting-started?tab=cli",
		cliCommand: "agy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	opencode: {
		id: "opencode",
		name: "OpenCode",
		packageName: "opencode-ai",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g opencode-ai",
		cliCommand: "opencode",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	dsh: {
		id: "dsh",
		name: "DSH",
		packageName: "@deepseek-ai/dsh",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @deepseek-ai/dsh",
		cliCommand: "dsh",
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
	durable: {
		id: "durable",
		name: "Pi Durable",
		packageName: "@earendil-works/pi-durable",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @earendil-works/pi-durable",
		cliCommand: null,
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
	keel: {
		id: "keel",
		name: "Keel",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "",
		cliCommand: null,
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
} as const;

export type NativeCliEngineId = keyof typeof ENGINE_CATALOG;
export type BuiltinEngineId = {
	[Id in NativeCliEngineId]: (typeof ENGINE_CATALOG)[Id]["packageName"] extends string ? Id : never;
}[NativeCliEngineId];

export type NativeCliInheritModel = Partial<Record<NativeCliEngineId, boolean>>;

export function normalizeNativeCliInheritModel(value: unknown): NativeCliInheritModel {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const result: NativeCliInheritModel = {};
	for (const engine of Object.values(ENGINE_CATALOG)) {
		const enabled = (value as Record<string, unknown>)[engine.id];
		if (engine.cliModelArgs && Object.hasOwn(value, engine.id) && typeof enabled === "boolean") {
			result[engine.id] = enabled;
		}
	}
	return result;
}

export function isNativeCliEngineId(value: unknown): value is NativeCliEngineId {
	return typeof value === "string" && Object.hasOwn(ENGINE_CATALOG, value);
}

export function isBuiltinEngineId(value: unknown): value is BuiltinEngineId {
	return isNativeCliEngineId(value) && ENGINE_CATALOG[value].packageName !== null;
}
