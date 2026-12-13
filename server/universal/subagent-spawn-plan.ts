import { pick, type ServerLang } from "../i18n.js";
import type { SubagentSpawnSpec } from "../core/runtime/domains/subagents/host.js";
import type { SubagentToolHost } from "../core/runtime/subagents.js";
import { clampThinkingLevelToSupported } from "../core/runtime/thinking-levels.js";

/**
 * 宿主侧派发的 spawn 规格：共享域那套 `SubagentSpawnSpec` + 本宿主额外的 `title`。
 *
 * 为什么要有这层：工具侧给宿主的入口是 12 个位置参数（`SubagentToolHost.spawnSubagent`），
 * 少传一位、错一位都不会报错——`isolation` / `thinking` 就这样被静默丢过。这里把入口收成
 * 一份具名对象，缺项一眼可见，判定也能脱离会话单测。
 */
export interface UniversalSubagentSpawnSpec extends SubagentSpawnSpec {
	/** 显示名；工具侧没有这个入参（缺省按提示词首行截取）。 */
	title?: string;
}

export interface SubagentSpawnPlanInput {
	spec: UniversalSubagentSpawnSpec;
	lang: ServerLang;
	engine: string;
	/** 命中的子代理模板（只读档位的兜底来源）。 */
	template?: { thinkingLevel?: string };
	/** 当前在跑的子代理数，与 `maxLive` 一起判并发闸。 */
	liveCount: number;
	maxLive: number;
}

/**
 * 把工具侧入口那串位置参数落成具名规格（**唯一解包点**）。
 *
 * 入参类型直接取工具契约自己的元组：契约加一位、改一次顺序，这里立刻类型报错，不会悄悄错位。
 * 曾经这里是 `_isolation` / `_extra` 未使用 = 静默丢，`thinking` 也从未被读过。
 */
export function subagentSpawnSpecOf(
	...args: Parameters<SubagentToolHost["spawnSubagent"]>
): UniversalSubagentSpawnSpec {
	const [prompt, type, cwd, templateName, model, parentId, persist, thinking, notifyOnDone, isolation, extra, signal] =
		args;
	return {
		prompt,
		type,
		cwd,
		templateName,
		model,
		parentId,
		persist,
		thinking,
		notifyOnDone,
		isolation,
		extra,
		signal,
	};
}

/**
 * 派发结论：只表达「能不能派、派的时候要带什么」，不做任何副作用。
 * 拒绝一律**说清楚为什么、出路是什么**——静默降级比报错更难查。
 */
export type SubagentSpawnPlan = { ok: true; thinking?: string } | { ok: false; error: string };

/**
 * 一个宿主派发子代理前的全部判定（纯函数）：
 *
 * 1. `notifyOnDone: "manual"` 只有 keel 引擎有人工收口；
 * 2. `isolation: "worktree"` 需要宿主自己建 Git 工作树并收尾，外部引擎没有这条路；
 * 3. 在跑数到顶就拒派（避免父回合卡在引擎侧排队）。
 *
 * 第 2 条是**显式拒绝**，不是静默丢弃：工具已经把「工作树隔离：已启用」写进了给模型的提示词，
 * 宿主再悄悄忽略等于对模型和用户同时撒谎。
 */
export function planSubagentSpawn(input: SubagentSpawnPlanInput): SubagentSpawnPlan {
	const { spec, lang, engine } = input;

	if (spec.notifyOnDone === "manual") {
		return {
			ok: false,
			error: pick(
				lang,
				"notifyOnDone=manual 只有 keel 引擎支持；本引擎请用默认通知或 false。",
				"notifyOnDone=manual is only supported by the keel engine; use the default notification or false here.",
			),
		};
	}

	if (spec.isolation === "worktree") {
		return {
			ok: false,
			error: pick(
				lang,
				`${engine} 引擎不支持子代理工作树隔离（需要宿主自己建 Git 工作树并收尾，外部引擎没有这条路）：请去掉 isolation，或在 keel 引擎的会话里派发。`,
				`The ${engine} engine cannot isolate subagents in a Git worktree (that needs a host-side worktree and finalize step, which external engines do not expose): drop \`isolation\` or dispatch from a keel-engine conversation.`,
			),
		};
	}

	if (input.liveCount >= input.maxLive) {
		return {
			ok: false,
			error: pick(
				lang,
				`同时运行的子代理数量已达上限（${input.maxLive} 个），请先用 wait 等一部分完成、或用 stop 停掉不需要的再派发`,
				`Active subagent limit reached (${input.maxLive} live). Wait for some with wait_all or stop unneeded ones with stop before spawning more`,
			),
		};
	}

	// 档位优先级：显式 `thinking` > 模板档位 > 跟随父会话（父会话的档位已经在驱动上，不用再设）。
	const requested = spec.thinking?.trim() || input.template?.thinkingLevel?.trim() || undefined;
	return { ok: true, thinking: requested };
}

/**
 * 把想要的档位收窄到驱动/模型实际支持的集合。
 * 驱动没报支持集（老驱动）时原样下发——由驱动自己决定接不接受。
 */
export function resolveSubagentThinking(
	desired: string | undefined,
	supported: readonly string[] | undefined,
): string | undefined {
	if (!desired) return undefined;
	if (!supported || supported.length === 0) return desired;
	return clampThinkingLevelToSupported(supported, desired);
}
