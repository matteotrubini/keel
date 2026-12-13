/**
 * 「需要会话实况」的三件工具挂载点：`communicate` / `compact_context` / `plan_update`。
 *
 * 它们与 `host-tool-mounts.ts` 的区别只有一个：除了对话元数据，还要**会话句柄**（消息体量）
 * 或**运行时分发口**（计划写入）。规则与理由都写在这里，`engine-sessions` 只递上下文。
 */
import type { HostToolPorts } from "../contracts/host-tools.js";
import type { PlanState, PlanStep } from "../protocol.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { makePlanUpdateTool } from "../adapters/tools/plan-update.js";
import { makeCommunicateToolFor, type CommunicationHostBundle } from "./communication-host.js";
import { compactContextToolsOf } from "./manual-compaction.js";

export interface SessionToolMountInput {
	conv: Conversation;
	/** Bot 执行 / Bot 私聊：跨对话协作与主动压缩都不参与。 */
	isBotFace: boolean;
	lang(): string;
	hostTools?: HostToolPorts;
	communication?: CommunicationHostBundle;
	/** 当前会话的消息（没开会话就是空数组）。 */
	messages(): readonly unknown[];
	/** 待执行压缩正文的 sidecar（工具登记时落盘，重启后可补做）。 */
	pendingCheckpoint?: import("./manual-compaction.js").PendingCheckpointStorePort;
	updatePlan(steps: PlanStep[], activeStepId?: string | null): PlanState | null;
	/** 人读摘要（`formatPlanSummary`）：格式单源在 domains，adapters 不跨层引。 */
	describePlan(plan: PlanState | null): string;
}

export function sessionHostToolsOf(input: SessionToolMountInput): unknown[] {
	const tools: unknown[] = [];
	const { conv } = input;

	/**
	 * `communicate`：子代理靠它回报/请示，父对话靠它下发。Bot 执行不参与
	 * （Bot 之间没有「同一项目」的概念，放进去只会撞 Bot 边界）。
	 */
	if (input.communication && !input.isBotFace) tools.push(makeCommunicateToolFor(input.communication, conv));

	// `compact_context`：模型主动压缩（排队 → 回合收口后执行）。
	tools.push(
		...compactContextToolsOf({
			hostTools: input.hostTools,
			conv,
			isBotFace: input.isBotFace,
			lang: input.lang,
			messages: input.messages,
			...(input.pendingCheckpoint ? { pendingCheckpoint: input.pendingCheckpoint } : {}),
		}),
	);

	/** `plan_update`：只对普通主对话（子代理写父对话的计划 = 两个写者）。 */
	if (conv.meta.kind === "user" && !input.isBotFace) {
		tools.push(
			makePlanUpdateTool({
				updatePlan: (steps, activeStepId) => input.updatePlan(steps, activeStepId),
				describePlan: input.describePlan,
			}),
		);
	}

	return tools;
}
