/**
 * keel 的能力面（唯一投影）：`KeelAgentDriver.getEngineCapabilities()` 只读这里的结果。
 *
 * 为什么要多这一层：keel 的能力位曾经是一张手写表（已删除），于是 `planMode` / `delegateMode` /
 * `presentFiles` 一路写着 true 而对应工具与门禁根本不在——设置页开着、跑起来什么也不发生。
 * 现在改成「结构性事实（本文件）+ 注册面（工具 / 服务）」喂给 `deriveEngineCapabilities()`：
 * 工具没了能力位就自己塌下去，不需要谁记得去改表。
 *
 * 边界：结构性事实只写引擎类自身能保证的东西（载体、转录、投递门、换工作区）；
 * 凡属于产品能力（工具、模式门禁）的，一律不许在这里写死。
 */
import { deriveEngineCapabilities, type EngineCapabilitySurface, type EngineGate } from "../engine-capabilities.js";
import type { AgentEngineCapabilities } from "../protocol.js";

/**
 * keel 的结构性事实（不随插件树变化）。
 *
 * `gates: []` 是默认：门禁是**装上去的**（`createPlanModeGate` 由宿主策略驱动），
 * 所以它随调用方传入（见 `KeelCapabilityInput.gates`），不写死在这里。
 * `delegate` 同理：委派门禁由宿主策略装上后（P20）才点亮开关。
 */
const KEEL_TRAITS: Omit<EngineCapabilitySurface, "tools" | "services" | "backends"> = {
	gates: [],
	// keel 收纯文本 / 图片 / 附件：宿主引用（页面 / 对话 / 文件）由宿主拍平后随提示词进来。
	promptReferences: true,
	switchableCwd: true,
	transcriptFork: true,
	ephemeralSessions: true,
	deliveryModes: ["run", "steer", "queue", "reject"],
};

export interface KeelCapabilityInput {
	/** 已装的产品门禁（宿主策略在就装 plan 门禁，不在就没装）。 */
	readonly gates?: readonly EngineGate[];
	/** 注册表里的工具名（`ToolRegistry.listAll()`）；host 未启动时为空。 */
	readonly tools: readonly string[];
	/** 微内核已提供的服务 key；host 未启动时用 Profile 的 `provides`（注册契约）。 */
	readonly services: readonly string[];
	/** 已装执行载体：默认仅 local；远程工作区换成 ssh 时传 ["local", "ssh"]，`remoteSsh` 随推导变真。 */
	readonly backends?: EngineCapabilitySurface["backends"];
}

export function keelCapabilitySurface(input: KeelCapabilityInput): EngineCapabilitySurface {
	return {
		...KEEL_TRAITS,
		backends: input.backends ?? ["local"],
		gates: input.gates ?? KEEL_TRAITS.gates,
		tools: input.tools,
		services: input.services,
	};
}

export function deriveKeelCapabilities(input: KeelCapabilityInput): AgentEngineCapabilities {
	return deriveEngineCapabilities(keelCapabilitySurface(input));
}

/**
 * 还没有任何席位时的保守答复：服务 / 工具面一律为空。
 * 席位一建立，驱动就按真实注册面推导，这份保守值随即被替换。
 */
export function keelFallbackCapabilities(): AgentEngineCapabilities {
	return deriveKeelCapabilities({ tools: [], services: [] });
}
