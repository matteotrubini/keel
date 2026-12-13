import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AGENT_TOOL_CATALOG,
	ASK_USER_QUESTION_TOOL_NAME,
	BROWSER_PAGE_TOOL_NAME,
	BROWSER_SCRIPT_TOOL_NAME,
	BROWSER_DESIGN_TOOL_NAME,
	CANVAS_TOOL_NAME,
	CLAIM_FILES_TOOL_NAME,
	CODEMODE_TOOL_NAME,
	COMPACT_CONTEXT_TOOL_NAME,
	DEVICE_COLLAB_TOOL_NAME,
	MEMORY_TOOL_NAME,
	BOT_MEMORY_TOOL_NAME,
	AGENT_BOT_TOOL_NAME,
	EVAL_TOOL_NAME,
	GROUP_BOT_TOOL_CATALOG,
	LSP_TOOL_NAME,
	MCP_MANAGE_TOOL_NAME,
	ENGINE_PLUGIN_TOOL_NAME,
	SANDBOX_TOOL_NAME,
	WORKTREE_TOOL_NAME,
	LOAD_TOOLS_TOOL_NAME,
	PATCH_TOOL_NAME,
	PLAN_UPDATE_TOOL_NAME,
	PHONE_TOOL_NAME,
	PRESENT_FILES_TOOL_NAME,
	SCHEDULE_TOOL_NAME,
	BG_TASK_TOOL_NAME,
	SKILL_TOOL_NAME,
	CONVERSATION_TOOL_NAME,
	COMMUNICATE_TOOL_NAME,
	TERMINAL_TOOL_NAMES,
	TOOL_SEARCH_TOOL_NAME,
	OBS_RECALL_TOOL_NAME,
} from "../../server/tool-manager.js";

it("merges transcript inspection into the conversation catalog entry", () => {
	expect(AGENT_TOOL_CATALOG.some((tool) => tool.name === "conversation_read")).toBe(false);
	expect(AGENT_TOOL_CATALOG.filter((tool) => tool.name === "conversation")).toHaveLength(1);
});

it("registers exactly one terminal catalog entry", () => {
	expect(TERMINAL_TOOL_NAMES).toEqual(["terminal"]);
	expect(AGENT_TOOL_CATALOG.filter((t) => t.name.startsWith("terminal")).map((t) => t.name)).toEqual(["terminal"]);
});

const KEEL_TOOLS_DIR = join(__dirname, "..", "..", "server", "core", "runtime", "adapters", "tools");
const AGENT_SERVICE_SRC = [
	readFileSync(join(__dirname, "..", "..", "server", "core", "runtime", "app", "engine-sessions.ts"), "utf8"),
	...readdirSync(KEEL_TOOLS_DIR)
		.filter((f) => f.endsWith(".ts"))
		.map((f) => readFileSync(join(KEEL_TOOLS_DIR, f), "utf8")),
].join("\n");

const INTRINSIC = new Set(["bash", "read", "edit"]);

const HARNESS = new Set([LOAD_TOOLS_TOOL_NAME]);

const BOT_ONLY = new Set(GROUP_BOT_TOOL_CATALOG.map((t) => t.name));

const FACTORY_TOOLS: Record<string, string[]> = {
	makeTerminalBashTool: ["bash"],
	makePersistentTerminalTools: [...TERMINAL_TOOL_NAMES],
	makeReadDirTool: ["read"],
	makeEditToolDefinition: ["edit"],
	makeSubagentTool: [CONVERSATION_TOOL_NAME],
	makeSubagentTools: [CONVERSATION_TOOL_NAME],
	makeCommunicateTool: [COMMUNICATE_TOOL_NAME],
	makeAskUserQuestionTool: [ASK_USER_QUESTION_TOOL_NAME],
	createAskQuestionTool: [ASK_USER_QUESTION_TOOL_NAME],
	makeBrowserPageTool: [BROWSER_PAGE_TOOL_NAME],
	makeBrowserScriptTool: [BROWSER_SCRIPT_TOOL_NAME],
	makeBrowserDesignTool: [BROWSER_DESIGN_TOOL_NAME],
	makePhoneTool: [PHONE_TOOL_NAME],
	makeClaimFilesTool: [CLAIM_FILES_TOOL_NAME],
	makePlanUpdateTool: [PLAN_UPDATE_TOOL_NAME],
	makePresentFilesTool: [PRESENT_FILES_TOOL_NAME],
	makeSkillTool: [SKILL_TOOL_NAME],
	makeCompactContextTool: [COMPACT_CONTEXT_TOOL_NAME],
	makeScheduleTool: [SCHEDULE_TOOL_NAME],
	makeBgTaskTool: [BG_TASK_TOOL_NAME],
	makeEvalTool: [EVAL_TOOL_NAME],
	makePatchTool: [PATCH_TOOL_NAME],
	makeLspTool: [LSP_TOOL_NAME],
	makeMcpManageTool: [MCP_MANAGE_TOOL_NAME],
	makeEnginePluginTool: [ENGINE_PLUGIN_TOOL_NAME],
	makeSandboxTool: [SANDBOX_TOOL_NAME],
	makeWorktreeTool: [WORKTREE_TOOL_NAME],
	makeDeviceCollabTool: [DEVICE_COLLAB_TOOL_NAME],
	makeMemoryTool: [MEMORY_TOOL_NAME],
	makeBotMemoryTool: [BOT_MEMORY_TOOL_NAME],
	makeAgentBotTool: [AGENT_BOT_TOOL_NAME],
	makeCanvasTool: [CANVAS_TOOL_NAME],
	makeObsRecallTool: [OBS_RECALL_TOOL_NAME],
	makeLoadToolsTool: [LOAD_TOOLS_TOOL_NAME],
	createCodemodeExtension: [CODEMODE_TOOL_NAME],
	createToolSearchExtension: [TOOL_SEARCH_TOOL_NAME],
};

/**
 * 真实挂载点：会话装配（`customToolsFor`）、宿主工具挂载表、子代理工具、工具桥接、
 * Bot 执行面、SDK 扩展、按需加载门控。**新增一个工具就要落在这里的某处**，否则就是死工具。
 */
const MOUNT_POINTS = [
	"server/core/runtime/app/engine-sessions.ts",
	"server/core/runtime/app/host-tool-mounts.ts",
	"server/core/runtime/app/session-tool-mounts.ts",
	"server/core/runtime/app/communication-host.ts",
	"server/core/runtime/app/tool-gating.ts",
	"server/core/runtime/subagents.ts",
	// pi 内置扩展（codemode / tool-search）的挂载点：清单从 pi 自己的 `builtInExtensions` 读，
	// 会话在 `session-opener.ts` 里装配（#1133）。
	"server/core/runtime/adapters/sdk/pi-builtin-extensions.ts",
	"server/tool-bridge-host.ts",
	"server/device-center/bot-tool-face.ts",
	"server/sdk-builtin-extensions.ts",
	// 组合根：宿主工具（`hostTools` 端口）的定义在这里构造，再交给内核挂载。
	"server/index.ts",
];

/**
 * 已知**没有挂载点**的工厂（棘轮：只许变短，挂上了就必须删掉）。
 * 每一条都要写清「为什么现在没有」：要么能力被别的机制替代，要么是待接的缺口。
 */
const NOT_MOUNTED: Record<string, string> = {
	// SDK 内置工具（bash / read / edit）由 guarded 包装提供，这些是旧实现留下的旁支。
	makeTerminalBashTool: "bash 走 SDK 内置 + guarded 包装",
	makeReadDirTool: "read 走 SDK 内置",
	makeEditToolDefinition: "edit 走 SDK 内置",
	makeAskUserQuestionTool: "内核适配器 createAskQuestionTool 替代",
	// 能力被并入 `conversation` / 扩展。
	makeEvalTool: "codemode 扩展替代",
};

/**
 * 标准引擎（pi/keel）自己的挂载点。与桥接分开算：桥接有、标准引擎没有 = 用户在默认引擎里
 * 打开一个默认就开着的开关却什么都拿不到（`present_files` / `skill` 就是这样丢了一版）。
 */
const PI_MOUNT_POINTS = [
	"server/core/runtime/app/engine-sessions.ts",
	"server/core/runtime/app/host-tool-mounts.ts",
	"server/core/runtime/app/session-tool-mounts.ts",
	"server/core/runtime/app/communication-host.ts",
	"server/core/runtime/app/tool-gating.ts",
	"server/core/runtime/subagents.ts",
	// pi 内置扩展的挂载点（内置引擎建会话时装配）。
	"server/core/runtime/adapters/sdk/pi-builtin-extensions.ts",
	// 组合根：`hostTools` 端口（schedule / present_files / skill）的定义在这里构造。
	"server/index.ts",
];

/** 默认开启、但标准引擎里确实还没有的工具（棘轮：只许变短）。 */
const PI_GAPS: Record<string, string> = {};

/** 经端口间接挂载（不是工厂直调），按工具名登记。 */
const PI_INDIRECT: Record<string, string> = {
	agent_bot: "经 bots 端口 creationTool 挂载（core-bot-adapter.ts）",
	obs_recall: "经 hostTools.obsRecall 端口挂载（定义在 server/obs-recall-tool.ts，server/index.ts 构造）",
};

/** 挂载点里真的被调用到的工厂名。 */
function mountedFactories(points: readonly string[] = MOUNT_POINTS): Set<string> {
	const found = new Set<string>();
	for (const rel of points) {
		const src = readFileSync(join(__dirname, "..", "..", rel), "utf8");
		for (const m of src
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.matchAll(
				/\b(make[A-Za-z]*Tools?|create[A-Za-z]*Tool|createCodemodeExtension|createToolSearchExtension)\s*\(/g,
			)) {
			found.add(m[1]);
		}
	}
	return found;
}

function calledFactories(): Set<string> {
	const lines = AGENT_SERVICE_SRC.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((l) => !/^\s*(\/\/|\*)/.test(l) && !/function\s+make/.test(l))
		.map((l) => l.replace(/\/\/.*$/, ""));
	const found = new Set<string>();
	for (const m of lines
		.join("\n")
		.matchAll(/\b(make[A-Za-z]*Tools?|createCodemodeExtension|createToolSearchExtension)\(/g))
		found.add(m[1]);
	return found;
}

describe("注册→目录", () => {
	it("每个注册工厂都在对照表里登记（新工厂必须当场分类：入目录还是内核）", () => {
		const unknown = [...calledFactories()].filter((f) => !(f in FACTORY_TOOLS));
		expect(
			unknown,
			`以下工厂在 agent-service.ts 里注册了工具，却没在 FACTORY_TOOLS 登记：${unknown.join(", ")}（入目录 or 内核白名单，二选一）`,
		).toEqual([]);
	});

	it("每个产出的工具名都有归属：目录、内核白名单或群组运行态专用", () => {
		const known = new Set(AGENT_TOOL_CATALOG.map((t) => t.name));
		const homeless: string[] = [];
		for (const [factory, tools] of Object.entries(FACTORY_TOOLS)) {
			for (const name of tools) {
				if (!known.has(name) && !INTRINSIC.has(name) && !HARNESS.has(name) && !BOT_ONLY.has(name)) {
					homeless.push(`${name}（来自 ${factory}）`);
				}
			}
		}
		expect(
			homeless,
			`以下工具注册了却无处可去：${homeless.join("、")}（进 AGENT_TOOL_CATALOG、INTRINSIC 或 GROUP_BOT_TOOL_CATALOG）`,
		).toEqual([]);
	});

	it("device_collab 作为群组专用运行时工具，不进普通用户 Web 设置目录", () => {
		expect(AGENT_TOOL_CATALOG.some((tool) => tool.name === DEVICE_COLLAB_TOOL_NAME)).toBe(false);
		expect(GROUP_BOT_TOOL_CATALOG.some((tool) => tool.name === DEVICE_COLLAB_TOOL_NAME)).toBe(true);
	});

	it("agent_bot 只对主智能体注册", () => {
		expect(AGENT_TOOL_CATALOG.some((tool) => tool.name === AGENT_BOT_TOOL_NAME)).toBe(true);
	});

	it("memory 已升级为全局统一记忆工具：进入 AGENT_TOOL_CATALOG，同时 Bot 工具面复用同一工具名", () => {
		expect(AGENT_TOOL_CATALOG.some((tool) => tool.name === MEMORY_TOOL_NAME)).toBe(true);
		expect(BOT_MEMORY_TOOL_NAME).toBe(MEMORY_TOOL_NAME);
		expect(GROUP_BOT_TOOL_CATALOG.some((tool) => tool.name === MEMORY_TOOL_NAME)).toBe(false);
	});

	it("目录里的每个工具都被某个工厂产出（反向：有目录无工厂 = 开关摆设）", () => {
		const produced = new Set(Object.values(FACTORY_TOOLS).flat());
		const unregistered = AGENT_TOOL_CATALOG.map((t) => t.name).filter((n) => !produced.has(n));
		expect(
			unregistered,
			`以下工具在目录里、却没有任何工厂产出它：${unregistered.join(", ")}（开关开了也没东西可开）`,
		).toEqual([]);
	});

	/**
	 * 上面那条只比对一张**手写对照表**，所以「工厂存在但没人调用」它永远是绿的：
	 * `schedule` 就这么死了一整版（定义在、开关在、AI 看不见）。真正算数的是**挂载点**——
	 * 只有这些文件里出现的工厂调用，才会变成会话里真能用的工具。
	 */
	it("每个工厂都真的挂在某个挂载点上（或写进棘轮表并说明原因）", () => {
		const mounted = mountedFactories();
		const missing = Object.keys(FACTORY_TOOLS).filter((f) => !mounted.has(f) && !(f in NOT_MOUNTED));
		expect(
			missing,
			`以下工厂没有任何挂载点调用它（= AI 看不见、设置开关是摆设）：${missing.join(", ")}\n` +
				`要么挂上（${MOUNT_POINTS.join(" / ")}），要么写进 NOT_MOUNTED 并说明替代/原因。`,
		).toEqual([]);
	});

	it("默认开启的工具在标准引擎里必须真的挂上（否则设置里那个开关是假的）", () => {
		const piMounted = mountedFactories(PI_MOUNT_POINTS);
		const piTools = new Set(
			Object.entries(FACTORY_TOOLS)
				.filter(([factory]) => piMounted.has(factory))
				.flatMap(([, tools]) => tools),
		);
		const missing = AGENT_TOOL_CATALOG.filter(
			(entry) =>
				entry.defaultOn && !piTools.has(entry.name) && !(entry.name in PI_GAPS) && !(entry.name in PI_INDIRECT),
		).map((entry) => entry.name);
		expect(missing, `以下默认开启的工具在标准引擎里没有挂载点（AI 看不见，开关是摆设）：${missing.join(", ")}`).toEqual(
			[],
		);
	});

	it("标准引擎的缺口/间接表没有陈旧条目", () => {
		const piMounted = mountedFactories(PI_MOUNT_POINTS);
		const piTools = new Set(
			Object.entries(FACTORY_TOOLS)
				.filter(([factory]) => piMounted.has(factory))
				.flatMap(([, tools]) => tools),
		);
		const stale = [...Object.keys(PI_GAPS), ...Object.keys(PI_INDIRECT)].filter(
			(name) => piTools.has(name) && !(name in PI_INDIRECT),
		);
		expect(stale, `以下工具已经挂上了，请从 PI_GAPS 删除：${stale.join(", ")}`).toEqual([]);
	});

	it("棘轮表里没有陈旧条目（挂上了就要从表里删掉，别让豁免变成永久) ", () => {
		const mounted = mountedFactories();
		const stale = Object.keys(NOT_MOUNTED).filter((f) => mounted.has(f) || !(f in FACTORY_TOOLS));
		expect(stale, `以下条目已不再成立，请从 NOT_MOUNTED 删除：${stale.join(", ")}`).toEqual([]);
	});

	it("核心内置工具不入目录（它们走设置页「核心工具」区，不占 OTHER_AGENT_TOOLS 目录行）", () => {
		const known = new Set(AGENT_TOOL_CATALOG.map((t) => t.name));
		expect([...INTRINSIC].filter((n) => known.has(n))).toEqual([]);
	});

	it("所有 Type.Unsafe 参数均显式声明 type（防 Moonshot 等严格端点 HTTP 400，#590）", () => {
		const serverDir = join(__dirname, "..", "..", "server");
		const missingType: string[] = [];
		for (const file of readdirSync(serverDir).filter((f) => f.endsWith(".ts"))) {
			const src = readFileSync(join(serverDir, file), "utf8");
			for (const m of src.matchAll(/Type\.Unsafe(?:<[^>]*>)?\(\s*\{([\s\S]*?)\}\s*\)/g)) {
				const body = m[1];
				if (!/\btype\s*:/.test(body)) {
					const line = src.slice(0, m.index ?? 0).split("\n").length;
					missingType.push(`${file}:${line}`);
				}
			}
		}
		expect(
			missingType,
			`以下 Type.Unsafe({...}) 缺少显式 type 字段，会导致严格校验端点返回 HTTP 400：${missingType.join(", ")}`,
		).toEqual([]);
	});
});
