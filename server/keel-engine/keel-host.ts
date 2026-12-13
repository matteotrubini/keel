/**
 * keel 的 host 启动装配（从 `keel-driver.ts` 的 `ensureHost()` 抽出）。
 *
 * 责任：把一份装配计划变成跑起来的 `PluginHost`——preProvide 宿主 transport、启动、
 * 补上模式门禁的当前状态、挂三段提示词槽（soul / plan-mode / delegate-mode）。
 *
 * 为什么值得独立：这几步有**顺序要求**（门禁状态必须在上线前补，否则首批工具调用不被拦；
 * 槽位必须在 composer 就绪后挂，否则提示词里永远缺那一段），抽出来后可以用假门禁直测。
 *
 * 边界：不创建会话、不取设置、不做提示词渲染——渲染逻辑仍由调用方以回调给出。
 */
import {
	PluginHost,
	type ModeGate,
	type ModelTransport,
	type PluginDef,
	type ProfilePatch,
} from "../../keel-engine/src/index.js";

export interface KeelHostSlots {
	/** 主提示词（已在 `replace` 模式整体替换时应返回空串）。 */
	readonly soul: () => string;
	readonly planMode: () => string;
	readonly delegateMode: () => string;
}

export interface KeelHostInput {
	readonly base: readonly PluginDef[];
	readonly patches: readonly ProfilePatch[];
	/** 宿主自带 transport（此时装配计划里已禁用引擎那份）。 */
	readonly transport?: ModelTransport;
	readonly planGate: ModeGate | null;
	readonly delegateGate: ModeGate | null;
	/** 当前开关状态：host 可能比开关晚建，启动后要补上。 */
	readonly enabled: { readonly planMode: boolean; readonly delegateMode: boolean };
	readonly slots: KeelHostSlots;
}

export async function startKeelHost(input: KeelHostInput): Promise<PluginHost> {
	const host = new PluginHost(input.base, input.patches);
	if (input.transport) host.preProvide("transport", input.transport);
	await host.start();

	// 先补状态再挂槽位：槽位渲染依赖开关，状态晚到会让第一轮误以为是关的。
	input.planGate?.setEnabled(input.enabled.planMode);
	input.delegateGate?.setEnabled(input.enabled.delegateMode);

	const composer = host.get("promptComposer");
	composer.addSlot({ id: "keel-soul", priority: 10, render: () => input.slots.soul() });
	composer.addSlot({ id: "plan-mode", priority: 20, render: () => input.slots.planMode() });
	composer.addSlot({ id: "delegate-mode", priority: 21, render: () => input.slots.delegateMode() });
	return host;
}
