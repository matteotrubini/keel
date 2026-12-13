/** 生产者的默认合并间隔（老实现 `SNAPSHOT_INTERVAL_MS`）：高频 `request()` 合并成一次出帧。 */
export const SNAPSHOT_INTERVAL_MS = 60;

export type SnapshotKind = "full" | "delta" | "skip";

export type SnapshotReason = "forced" | "no-baseline" | "conversation-changed" | "unchanged" | "appended";

export interface SnapshotPlanInput {
	/** 本 sink 上一次真出帧的 rev（`0` = 从未出帧，没有基线）。 */
	lastRev: number;
	/** 这一次候选的 rev（由生产者分配，出帧时才提交）。 */
	rev: number;
	/** 与本 sink 上一帧相比，内容是否变了（内容键 + 消息 id 序列）。 */
	changed: boolean;
	/** 目标对话与本 sink 上一帧是否同一个。 */
	sameConversation: boolean;
	/** 别信基线：改过已入列消息（增量装不下的变化）/ 客户端自报没有状态。 */
	forceFull: boolean;
}

export interface SnapshotPlan {
	kind: SnapshotKind;
	/** 这一帧（可能的）rev；`skip` 时是「本来会用上的」rev，调用方不得提交。 */
	rev: number;
	reason: SnapshotReason;
}

/**
 * 出帧决策单源：**只看内容**，不看时间。
 *
 * 为什么没有间隔闸：节流/合并是生产者的事（它知道「什么时候该拼一份内容」，见
 * `SnapshotPublisher.request()` 与通用引擎的调帧层）。决策表一旦也读时钟，同一份内容就会
 * 在两处被判成「太早了」，而调用方以为已经通知过客户端——而且**每个 sink 的节奏不同**，
 * 一个时间窗管所有 sink 必然让落后方收不到该补的帧。
 *
 * `skip` 只表示「这一轮不发」：调用方不得提交 rev（基线停在上一帧）。
 */
export function planSnapshot(input: SnapshotPlanInput): SnapshotPlan {
	const { rev } = input;
	if (input.forceFull) return { kind: "full", rev, reason: "forced" };
	if (input.lastRev <= 0) return { kind: "full", rev, reason: "no-baseline" };
	if (!input.sameConversation) return { kind: "full", rev, reason: "conversation-changed" };
	if (!input.changed) return { kind: "skip", rev, reason: "unchanged" };
	return { kind: "delta", rev, reason: "appended" };
}
