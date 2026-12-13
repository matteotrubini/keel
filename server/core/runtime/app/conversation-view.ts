/**
 * 快照里「当前对话面」的**投影单源**：域/宿主给的视图 + 内核自己就能答的那几项。
 *
 * 为什么单独一个文件：这层投影属于纯计算（输入齐了就能算出视图，不碰会话/注册表），
 * 留在 `client-runtime.ts` 里只会把它撑过 600 行红线（守卫：`tests/unit/core-boundaries.test.ts`）。
 * 运行时只负责**取料**（宿主投影、stats、nativeCli、plan），合成规则全在这里。
 */
import type { SnapshotConversationView } from "../contracts/snapshot-view.js";
import type { NativeCliConversation, PlanState } from "../protocol.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { isDraftEphemeral } from "../kernel/conversation/index.js";

export interface ConversationViewInputs {
	conv: Conversation;
	/** 宿主/域给的投影；缺省等价于 `emptyView(conv)`。 */
	hostView: SnapshotConversationView;
	/** 内核自己算的统计（宿主的 `stats` 优先，传 undefined 表示宿主没给）。 */
	kernelStats?: SnapshotConversationView["stats"];
	/** 本对话绑定的原生 CLI 会话（宿主投影优先）。 */
	kernelNativeCli?: NativeCliConversation;
	/** 计划看板缓存里这一份（`plan_update` 写的那一份）。 */
	plan: PlanState | null;
}

/**
 * 合成对话视图。三条覆盖规则都是「内核说了算，宿主给了就尊重」：
 *
 * 1. `isEphemeral`：聚合根是唯一所有者，宿主的投影里没有这一项；
 * 2. `stats`：宿主能算分类与软上限，给了就以它为准，不拿内核这份半熟的覆盖回去；
 * 3. `plan`：**必须进快照**。客户端收到任何一帧快照都整体替换 `state`，快照里没有 `plan`
 *    就等于把 `plan_updated` 刚设上的看板抹掉（表现为「plan_update 调用无效」）。
 */
export function projectConversationView(input: ConversationViewInputs): SnapshotConversationView {
	const { conv, hostView } = input;
	const stats = hostView.stats ?? input.kernelStats;
	const bot =
		hostView.bot ?? (conv.meta.botId ? { id: conv.meta.botId, name: conv.meta.botName ?? conv.meta.botId } : null);
	const nativeCli = hostView.nativeCli ?? input.kernelNativeCli;
	return {
		...hostView,
		isEphemeral: isDraftEphemeral(conv.meta.kind, conv.ephemeral),
		bot,
		plan: input.plan,
		...(stats ? { stats } : {}),
		...(nativeCli ? { nativeCli } : {}),
		...(conv.retry ? { retry: conv.retry } : {}),
	};
}
