/**
 * 投递语义的**共同词汇**（契约）：两个引擎的入站门同构、但不共享同一张表。
 *
 * 为什么不合并实现：keel 的门输入是 `(相位, 投递类型)`（引擎自己拥有回合循环，才有 steer 这一格）；
 * 宿主（pi）的门输入只有门态（`open / compacting / closed`），"怎么塞进正在跑的那一轮"由
 * `planLiveDelivery` 单独回答。强行合并要么给宿主加它没有的相位，要么丢掉引擎的 steer 语义——
 * 那会把两张正确的表揉成一张错的。
 *
 * 所以契约包只锁**词汇与保证**：任何引擎的入站判据都必须恰好返回这四者之一，且必须兑现对应保证。
 * 跨引擎的对齐由守卫断言（`tests/unit/delivery-semantics.test.ts`），而不是共享代码。
 */

/** 入站投递的四种结论（唯一词汇）。 */
export type DeliveryOutcome = "run" | "steer" | "queue" | "reject";

export const DELIVERY_OUTCOMES: readonly DeliveryOutcome[] = ["run", "steer", "queue", "reject"];

/**
 * 每个结论必须兑现的保证。引擎实现可以有自己的相位名，但落到这四条上就不能打折：
 * - `run`：立刻开一轮，且这段输入会被模型看到；
 * - `steer`：进入**正在跑的那一轮**（本轮工具结束后注入），不新开轮次；
 * - `queue`：现在不收，但**必须留队重投**（绝不静默丢弃）；
 * - `reject`：会话已退役，fail-closed 拒收（不复活、不假装成功）。
 */
export const DELIVERY_GUARANTEES: Readonly<Record<DeliveryOutcome, string>> = Object.freeze({
	run: "start a turn now; the input reaches the model",
	steer: "inject into the running turn (after the current tool), do not start a new turn",
	queue: "hold the input and retry when the gate opens; never silently drop it",
	reject: "the session is retired: fail closed, never resurrect it",
});

/** 宿主侧门态（pi 的 `TurnGateState` 与本包同名同义；守卫会断言两者一致）。 */
export type HostGateState = "open" | "compacting" | "closed";

/** 引擎相位（keel 的子集；只列与宿主门态**同构**的那三个）。 */
export type MappedEnginePhase = "idle" | "compacting" | "retired";

/**
 * 宿主门态 → 引擎相位：两个引擎"同构"的唯一定义。
 * 宿主没有 `running`（它不在引擎的回合里），所以这里不映射那一格。
 */
export function enginePhaseForHostGate(state: HostGateState): MappedEnginePhase {
	if (state === "closed") return "retired";
	if (state === "compacting") return "compacting";
	return "idle";
}

/** 宿主门态对应的期望结论（宿主侧自己的契约，等价于 `turnGateOf` + 调用方约定）。 */
export function outcomeForHostGate(state: HostGateState): DeliveryOutcome {
	return state === "closed" ? "reject" : state === "compacting" ? "queue" : "run";
}
