/**
 * 能力位单源：协议类型 + 引擎默认能力集 + **从注册面推导**。
 *
 * 职责：`AgentEngineCapabilities` 的每个位在这里都必须有一条判据（`CAPABILITY_RULES` 是穷尽的
 * `Record<keyof AgentEngineCapabilities, …>`，协议加一位不写规则就编译不过）。于是「能力位是声明的，
 * 不是注册的投影」这类说谎开关结构性不存在——宿主 / 设置页 / CLI 只读 `deriveEngineCapabilities()`
 * 的结果，不许再另写一张手写表。
 *
 * 边界：纯数据 + 纯函数，零 IO（契约包的唯一依赖是 `./protocol.js`）。默认表只服务**尚在自证的路上**的引擎
 * （pi / universal / durable）；keel 已改为推导（`server/keel-engine/keel-capabilities.ts`）。
 *
 * 位置：`server/core/contracts/` —— 引擎、宿主、设置页共用；`server/core/runtime/engine-capabilities.ts`
 * 只是 re-export 垫片（守卫：`tests/unit/keel-contracts.test.ts`）。
 */
import type { AgentEngineCapabilities } from "./protocol.js";

export const DEFAULT_PI_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: true,
	sandboxes: true,
	workspaceRoots: true,
	conversationRef: true,
	pageRef: true,
	presentFiles: true,
	planMode: true,
	delegateMode: true,
	subagents: true,
	toolPromptOverride: true,
	lazyTools: true,
	softCap: true,
	treeFork: true,
	messageEdit: true,
	steer: true,
	ephemeralChat: true,
});

export const DEFAULT_UNIVERSAL_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: false,
	sandboxes: false,
	workspaceRoots: false,
	conversationRef: false,
	pageRef: true,
	presentFiles: false,
	planMode: false,
	delegateMode: false,
	subagents: true,
	toolPromptOverride: false,
	lazyTools: false,
	softCap: false,
	treeFork: false,
	messageEdit: false,
	steer: false,
	ephemeralChat: true,
});

export const DEFAULT_DURABLE_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: false,
	sandboxes: false,
	workspaceRoots: true,
	conversationRef: true,
	pageRef: true,
	presentFiles: true,
	planMode: false,
	delegateMode: false,
	subagents: true,
	toolPromptOverride: false,
	lazyTools: false,
	softCap: false,
	treeFork: true,
	messageEdit: true,
	steer: true,
	ephemeralChat: true,
});

/** 执行载体种类（`ExecutionBackend.kind` 的窄集合；ssh / 沙盒只是换一个载体）。 */
export type EngineBackendKind = "local" | "ssh" | "sandbox";

/** 引擎侧的投递形态（与宿主投递口 `TurnRunner.deliver()` 的回执对齐：run→started / steer→delivered / queue→queued / reject→missed）。 */
export type EngineDeliveryMode = "run" | "steer" | "queue" | "reject";

/**
 * 已装的产品门禁。模式 = 门禁中间件 + 提示词槽 + 工具（见 `architecture-keel-engine-target.md` §二），
 * 所以「有没有这个门」必须能被观察到；没有门的引擎不许把模式开关点亮。
 */
export type EngineGate = "plan" | "delegate";

/**
 * 推导能力位的唯一输入：**引擎能观察到的注册面**，不是产品声明。
 *
 * `tools` / `services` 读注册表（`ToolRegistry.listAll()` / `host.dump().services`）；
 * `backends` 读已装配的执行载体；`gates` 读已挂的产品门禁；其余是引擎类的结构性事实。
 */
export interface EngineCapabilitySurface {
	readonly tools: readonly string[];
	readonly services: readonly string[];
	readonly backends: readonly EngineBackendKind[];
	readonly gates: readonly EngineGate[];
	/**
	 * 引擎接受宿主把引用（页面 / 对话 / 文件）折进提示词。这是**提示词通道**的事实，与工具无关：
	 * 引用在宿主侧就拍平成文本 / 附件，引擎只要收提示词就成立。
	 */
	readonly promptReferences: boolean;
	/** 引擎能换工作区根（驱动实现 `setCwd` 并重建执行载体）。 */
	readonly switchableCwd: boolean;
	/** 转录支持任意叶分叉（`fork(leafId)`），分叉与历史编辑共用这一条。 */
	readonly transcriptFork: boolean;
	/** 会话可以只活在内存里（随手问 / 试跑），不强制落盘。 */
	readonly ephemeralSessions: boolean;
	readonly deliveryModes: readonly EngineDeliveryMode[];
}

type CapabilityRule = (surface: EngineCapabilitySurface) => boolean;

/**
 * 判据表（唯一一张）：每个能力位凭什么为真，全写在这里。
 * 顺序无关；键集合受类型约束，与协议一一对应。
 */
const CAPABILITY_RULES: Readonly<Record<keyof AgentEngineCapabilities, CapabilityRule>> = {
	remoteSsh: (s) => s.backends.includes("ssh"),
	sandboxes: (s) => s.backends.includes("sandbox"),
	workspaceRoots: (s) => s.switchableCwd,
	conversationRef: (s) => s.promptReferences,
	pageRef: (s) => s.promptReferences,
	presentFiles: (s) => s.tools.includes("present_files"),
	// 计划模式既要能改计划（工具），也要真的有写门禁；只满足一半就是把「开了也不挡写」点亮。
	planMode: (s) => s.tools.includes("plan_update") && s.gates.includes("plan"),
	delegateMode: (s) => s.gates.includes("delegate"),
	// 原生子代理插件在就不存在「宿主代派」的歧义：只有引擎自己能开子会话才算有这个能力。
	subagents: (s) => s.tools.includes("spawn_subagent"),
	toolPromptOverride: (s) => s.services.includes("promptComposer"),
	lazyTools: (s) => s.tools.includes("tool_search"),
	softCap: (s) => s.services.includes("compactor"),
	treeFork: (s) => s.transcriptFork,
	messageEdit: (s) => s.transcriptFork,
	steer: (s) => s.deliveryModes.includes("steer"),
	ephemeralChat: (s) => s.ephemeralSessions,
};

/** 能力位名单（从判据表导出，不另存一份；守卫据此断言覆盖率）。 */
export const ENGINE_CAPABILITY_NAMES = Object.keys(CAPABILITY_RULES) as ReadonlyArray<keyof AgentEngineCapabilities>;

export function deriveEngineCapabilities(surface: EngineCapabilitySurface): AgentEngineCapabilities {
	const flags: Record<string, boolean> = {};
	for (const name of ENGINE_CAPABILITY_NAMES) flags[name] = CAPABILITY_RULES[name](surface);
	return flags as unknown as AgentEngineCapabilities;
}

export function resolveEngineCapabilities(
	caps?: Partial<AgentEngineCapabilities> | null,
	base: AgentEngineCapabilities = DEFAULT_UNIVERSAL_CAPABILITIES,
): AgentEngineCapabilities {
	return {
		...base,
		...caps,
	};
}
