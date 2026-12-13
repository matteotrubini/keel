/**
 * 投递门（唯一判据）：`(相位, 投递类型) → run / steer / queue / reject`。
 *
 * 为什么单独成文件：入站路径不止一条（用户提示、定时唤醒、子代理回传、协作消息），
 * 只要让每条路径各自判一次「现在能不能投」，每多一种门（压缩、退役、等候回话）就会有几个点
 * 不认识它——宿主侧同形收口在 `server/core/runtime/domains/turns/gate.ts`，engine 侧也收口在这里。
 *
 * 与宿主门的关系：两张表各自的相位由各自的运行时拥有（engine 没有 Conversation），所以是**同构**
 * 而不是共享——合并要等 engine 接管宿主相位机，属目标形态（`architecture-keel-engine-target.md`）。
 *
 * 边界：纯函数、零 IO；只回答“怎么投”，不负责排队与执行（那是 `AgentSession` 的事）。
 */

/**
 * 会话相位。定义放在投递门里：它是判据的输入，两个文件各写一份就会分家
 * （`session.ts` 只 re-export 给外部使用）。
 */
export type SessionPhase = "idle" | "running" | "compacting" | "retiring" | "retired";

/** 一段输入想以什么身份进入会话。 */
export type DeliveryKind = "prompt" | "steer" | "follow_up";

/**
 * - `run`：立即起一轮；
 * - `steer`：塞进正在跑的那一轮（本轮工具结束后注入）；
 * - `queue`：现在不能投，留在意图队列里等门开（压缩结束 / 本轮收尾）；
 * - `reject`：会话已退役，fail-closed 拒收（绝不静默丢弃、也不复活）。
 */
export type DeliveryVerdict = "run" | "steer" | "queue" | "reject";

/**
 * 唯一判据。
 *
 * 顺序有讲究：`retiring` / `retired` 先判——相位在退役后是不可信的（`streaming` 之类的读数都是
 * 僵尸状态），按它去 steer 就是把消息塞进一条永远不存在的轮次里。
 *
 * `compacting` 期间的 `steer` 也一律 `queue`：压缩会整体替换消息集，插进正在压缩的那一轮必然被吞掉；
 * 排队到压缩结束后作为新的一轮投递，语义（这段话要送达）仍然成立。
 */
export function deliveryMode(phase: SessionPhase, kind: DeliveryKind): DeliveryVerdict {
	if (phase === "retiring" || phase === "retired") return "reject";
	if (phase === "running") return kind === "steer" ? "steer" : "queue";
	if (phase === "compacting") return "queue";
	// idle：没有在跑的轮次，steer 等同于开新一轮（“插话”没有可插的对象）。
	return "run";
}

/** 判据表的完整定义域：守卫按这个笛卡尔积断言，保证每个格子都有明确结论。 */
export const DELIVERY_PHASES: readonly SessionPhase[] = ["idle", "running", "compacting", "retiring", "retired"];
export const DELIVERY_KINDS: readonly DeliveryKind[] = ["prompt", "steer", "follow_up"];
