/**
 * 引擎装配的**唯一入口**：装配计划 → 跑起来的 host（设计稿 §六.7「零特权装配」）。
 *
 * 为什么要有这一层：`buildKeelPlan`（造计划）与 `startKeelHost`（启动）以前是两个公开步骤，
 * 于是每个调用方（驱动、一致性验收、远程/沙盒接线测试）都自己拼一遍 `{ base, patches, gates,
 * enabled, slots }`。拼错一项不会报错：少传 `enabled` 就是"模式开着但首轮不拦"，少传 transport
 * 就是"悄悄用了引擎自带的 pi-ai 传输"。
 *
 * 边界：不读设置（`slots` 由调用方以闭包给）、不建会话、不碰磁盘；只负责「计划 → host」。
 */
import type { ModelTransport, PluginHost } from "../../keel-engine/src/index.js";
import { startKeelHost, type KeelHostSlots } from "./keel-host.js";
import type { KeelPlan } from "./keel-plan.js";
import { buildKeelPlan, type KeelPlanContext } from "./keel-plan.js";

export interface KeelEngineRuntime {
	/** 当前开关状态：host 可能比开关晚建，启动时要补上。 */
	readonly planMode: boolean;
	readonly delegateMode: boolean;
	/** 三段提示词槽（宿主产文案，引擎只拼接）。 */
	readonly slots: KeelHostSlots;
	/** 宿主自带 transport（不给则用引擎自带的 pi-ai 传输行）。 */
	readonly transport?: ModelTransport;
}

export interface KeelEngine {
	readonly plan: KeelPlan;
	readonly host: PluginHost;
}

/** 从已有计划启动（驱动在 host 未起时也要读计划算能力面，所以保留这条路径）。 */
export async function startKeelEngine(plan: KeelPlan, runtime: KeelEngineRuntime): Promise<KeelEngine> {
	const host = await startKeelHost({
		base: plan.base,
		patches: plan.patches,
		...(runtime.transport ? { transport: runtime.transport } : {}),
		planGate: plan.planGate,
		delegateGate: plan.delegateGate,
		enabled: { planMode: runtime.planMode, delegateMode: runtime.delegateMode },
		slots: runtime.slots,
	});
	return { plan, host };
}

/** 一步到位：装配计划 + 启动。CLI / Web / Bot / 测试都该走这一条。 */
export async function createKeelEngine(ctx: KeelPlanContext, runtime: KeelEngineRuntime): Promise<KeelEngine> {
	return startKeelEngine(buildKeelPlan(ctx), runtime);
}
