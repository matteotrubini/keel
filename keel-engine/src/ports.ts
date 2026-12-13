/**
 * 端口清单（唯一一份）：引擎与外界之间的**全部**通道。
 *
 * 为什么要有这份清单：不变量 2「端口闭合」——新增第九个通道必须先改这里，否则引擎会悄悄
 * 长出平行通道（历史反例：driver 里逐条手调 sink、审批写在引擎插件里、上下文发现在核心里扫盘）。
 * 守卫 `tests/unit/keel-engine-ports.test.ts` 会断言清单恰好八条、`ServiceMap` 的每个键都被
 * 某个端口认领（或显式登记为内部协作服务）、`requires` 只引用已认领的键。
 *
 * 边界：只做声明，不构造、不注入；注入点在 `kernel/host.ts`（service）、`AgentSession` /
 * `Transcript` 的构造参数（constructor）与 `TurnEvent` 流（event）。
 */
import type { ServiceKey } from "./kernel/types.js";

/** 通道形态：容器服务 / 构造参数 / 事件流。非 service 通道不进 `ServiceMap`。 */
export type PortChannel = "service" | "constructor" | "event";

export type KeelPortId =
	| "modelTransport"
	| "executionBackend"
	| "toolSource"
	| "promptSlot"
	| "middleware"
	| "transcriptStore"
	| "eventSink"
	| "clockId";

export interface PortDescriptor {
	readonly id: KeelPortId;
	/** 设计稿 §四 表格里的名字（守卫会拿它对文档，改名必须两处一起改）。 */
	readonly docName: string;
	/** 代码里的契约符号（可多个：`Clock` / `IdFactory` 是同一通道的两半）。 */
	readonly contracts: readonly string[];
	readonly channel: PortChannel;
	/** service 通道认领的 `ServiceMap` 键；空数组 = 不走容器。 */
	readonly serviceKeys: readonly ServiceKey[];
	/** 宿主实现或引擎内默认实现的位置，便于找例子。 */
	readonly implementedIn: readonly string[];
}

export const KEEL_PORTS: readonly PortDescriptor[] = [
	{
		id: "modelTransport",
		docName: "ModelTransport",
		contracts: ["ModelTransport"],
		channel: "service",
		serviceKeys: ["transport"],
		implementedIn: ["transport/pi-ai-transport.ts"],
	},
	{
		id: "executionBackend",
		docName: "ExecutionBackend",
		contracts: ["ExecutionBackend", "PathGuard"],
		channel: "service",
		serviceKeys: ["execBackend"],
		implementedIn: ["backends/local.ts"],
	},
	{
		id: "toolSource",
		docName: "ToolSource",
		contracts: ["ToolRegistry"],
		channel: "service",
		serviceKeys: ["tools"],
		implementedIn: ["runtime/tool-registry.ts", "plugins/host-tools.ts"],
	},
	{
		id: "promptSlot",
		docName: "PromptSlot",
		contracts: ["PromptComposer"],
		channel: "service",
		serviceKeys: ["promptComposer"],
		implementedIn: ["runtime/prompt-composer.ts"],
	},
	{
		id: "middleware",
		docName: "Middleware",
		contracts: ["ToolRegistry"],
		channel: "service",
		serviceKeys: ["tools"],
		implementedIn: ["plugins/plan-mode.ts", "plugins/fs-tools.ts"],
	},
	{
		id: "transcriptStore",
		docName: "TranscriptStore",
		contracts: ["Transcript"],
		channel: "constructor",
		serviceKeys: [],
		implementedIn: ["runtime/transcript.ts"],
	},
	{
		id: "eventSink",
		docName: "EventSink",
		contracts: ["TurnEvent"],
		channel: "event",
		serviceKeys: [],
		implementedIn: ["runtime/turn-loop.ts", "runtime/session.ts"],
	},
	{
		id: "clockId",
		docName: "Clock / Id",
		contracts: ["Clock", "IdFactory"],
		channel: "constructor",
		serviceKeys: [],
		implementedIn: ["runtime/clock.ts"],
	},
];

/**
 * 内部协作服务：进容器但不构成对外通道的键。
 * 每一项都要写清「为什么它不是端口」，否则守卫会逼你把它登记成第九个端口。
 */
export const INTERNAL_SERVICES: readonly { readonly key: ServiceKey; readonly why: string }[] = [
	{
		key: "compactor",
		why: "宿主提供的压缩策略，只被 session 内部调用；它自己的模型调用仍走 ModelTransport，所以不另开通道",
	},
];

/** 被端口认领的 service 键（去重）。 */
export function claimedServiceKeys(ports: readonly PortDescriptor[] = KEEL_PORTS): readonly ServiceKey[] {
	return [...new Set(ports.flatMap((port) => port.serviceKeys))].sort();
}
