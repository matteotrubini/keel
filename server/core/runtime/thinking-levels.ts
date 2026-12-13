/**
 * 思考档位词表（单源）：由弱到强，模型支持集只是它的子集。
 *
 * 曾经有 12 处各写一遍数组（driver 默认值、「凭支持集收窄」的顺序、durable 模型目录、
 * 群组路由校验、斜杠命令回退…）。加/改名一个档位时漏改任何一处，就会出现
 * 「UI 里有这个档位、驱动查 indexOf 得 -1 于是静默降成 off」这种错位。
 *
 * 纯常量 + 纯函数：不 import 任何模块。
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * 把想要的档位收窄到模型支持集：先往后找最近的更强档位，再往前找更弱档位。
 *
 * 收窄规则属于「档位词表」本身：曾经散在各调用点各写一遍顺序，加档位时漏改一处就会静默降成 `off`。
 * 纯函数，不依赖任何驱动。
 */
export function clampThinkingLevelToSupported(supported: readonly string[], current: string): string {
	if (supported.includes(current)) return current;
	const curIdx = THINKING_LEVELS.indexOf(current as ThinkingLevel);
	if (curIdx === -1) return supported[0] ?? "off";
	for (let i = curIdx; i < THINKING_LEVELS.length; i++) {
		if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	for (let i = curIdx - 1; i >= 0; i--) {
		if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	return supported[0] ?? "off";
}
