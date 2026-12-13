/**
 * 模式门禁的通用实现（`Middleware` 扩展点）：计划模式与委派模式共用同一套机制。
 *
 * 为什么合并：两种模式在引擎里的形状完全一样——「开关 + 按宿主给的拒绝理由拦截工具调用」；
 * 差别只在宿主策略（什么算越界）与提示词。写成两份会立刻分叉（一处修好、一处漏）。
 *
 * 边界：门禁常驻、按开关生效（关闭时纯直通）；不做工具白名单裁剪——模型需要看到被拒的工具与理由。
 * 判定不在这里：产品语义（只读白名单、委派边界）单源在宿主。
 */
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

export interface ModeGateDenialInput {
	readonly toolName: string;
	readonly args: Record<string, unknown>;
}

export interface ModeGateOptions {
	/** 插件行 id（`plan-gate` / `delegate-gate`），决定 `host.dump()` 里看起来像谁。 */
	readonly id: string;
	readonly description?: string;
	/** 返回拒绝原因；`null` 表示放行。 */
	readonly denial: (call: ModeGateDenialInput) => string | null;
}

export interface ModeGate {
	/** 装进 Profile 的插件行。 */
	readonly plugin: PluginDef;
	setEnabled(enabled: boolean): void;
	isEnabled(): boolean;
}

export function createModeGate(options: ModeGateOptions): ModeGate {
	let enabled = false;

	const plugin: PluginDef = {
		id: options.id,
		description: options.description ?? "Mode gate: deny tool calls the host policy rejects while the mode is on",
		requires: ["tools"],
		apply(ctx) {
			ctx.effect(
				ctx.get("tools").use(async (call, next) => {
					if (!enabled) return next();
					const reason = options.denial({ toolName: call.tool.name, args: call.args });
					if (reason === null) return next();
					return textResult(reason, true);
				}),
			);
		},
	};

	return {
		plugin,
		setEnabled(next: boolean) {
			enabled = next;
		},
		isEnabled: () => enabled,
	};
}
