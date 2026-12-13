/**
 * 快照「当前对话面」投影（`server/core/runtime/app/conversation-view.ts`）的语义单测。
 *
 * 三条覆盖规则都是踩过坑的：
 *   1. `isEphemeral` 只由聚合根给（宿主投影里没有这一项）；
 *   2. 宿主给了 `stats` 就尊重宿主（它能算分类与软上限），内核那份不覆盖回去；
 *   3. `plan` **必须进快照** —— 客户端任何一帧快照都整体替换 `state`，缺了它 `plan_update`
 *      刚设上的看板会亮不到一帧就消失（表现为「工具调了但没效果」）。
 */
import { describe, expect, it } from "vitest";
import { projectConversationView } from "../../server/core/runtime/app/conversation-view.js";
import type { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import type { SnapshotConversationView } from "../../server/core/runtime/contracts/snapshot-view.js";

function conv(over: { ephemeral?: boolean; botId?: string; botName?: string } = {}): Conversation {
	return {
		id: "c1" as Conversation["id"],
		ephemeral: over.ephemeral ?? false,
		meta: {
			sessionFile: "/tmp/s.jsonl",
			...(over.botId ? { botId: over.botId, botName: over.botName } : {}),
		},
	} as unknown as Conversation;
}

function hostView(over: Partial<SnapshotConversationView> = {}): SnapshotConversationView {
	return {
		conversationId: "c1",
		sessionId: "s1",
		messages: [],
		streamingMessage: null,
		isStreaming: false,
		model: null,
		thinkingLevel: "medium",
		availableThinkingLevels: [],
		tools: [],
		steering: [],
		followUp: [],
		...over,
	} as SnapshotConversationView;
}

const PLAN = { activeStepId: "a", steps: [] } as unknown as NonNullable<SnapshotConversationView["plan"]>;

describe("projectConversationView", () => {
	it("plan 进快照（缺了它 plan_update 的看板会被下一帧抹掉）", () => {
		expect(projectConversationView({ conv: conv(), hostView: hostView(), plan: PLAN }).plan).toEqual(PLAN);
		expect(projectConversationView({ conv: conv(), hostView: hostView(), plan: null }).plan).toBeNull();
	});

	it("isEphemeral 由聚合根决定，宿主投影覆盖不了", () => {
		const view = projectConversationView({
			conv: conv({ ephemeral: true }),
			hostView: hostView({ isEphemeral: false } as Partial<SnapshotConversationView>),
			plan: null,
		});
		expect(view.isEphemeral).toBe(true);
	});

	it("宿主给了 stats 就用宿主的；没给才用内核算的", () => {
		const hostStats = { totalMessages: 7 } as NonNullable<SnapshotConversationView["stats"]>;
		const kernelStats = { totalMessages: 3 } as NonNullable<SnapshotConversationView["stats"]>;
		expect(
			projectConversationView({ conv: conv(), hostView: hostView({ stats: hostStats }), kernelStats, plan: null })
				.stats,
		).toBe(hostStats);
		expect(projectConversationView({ conv: conv(), hostView: hostView(), kernelStats, plan: null }).stats).toBe(
			kernelStats,
		);
	});

	it("bot 缺省从聚合根取，宿主给了就尊重", () => {
		expect(projectConversationView({ conv: conv({ botId: "b1" }), hostView: hostView(), plan: null }).bot).toEqual({
			id: "b1",
			name: "b1",
		});
		const hostBot = { id: "b2", name: "Bot Two" };
		expect(
			projectConversationView({ conv: conv({ botId: "b1" }), hostView: hostView({ bot: hostBot }), plan: null }).bot,
		).toBe(hostBot);
	});

	it("nativeCli 缺省用内核的，宿主给了就尊重", () => {
		const kernelCli = { kind: "cli" } as unknown as NonNullable<SnapshotConversationView["nativeCli"]>;
		expect(
			projectConversationView({ conv: conv(), hostView: hostView(), kernelNativeCli: kernelCli, plan: null }).nativeCli,
		).toBe(kernelCli);
		const hostCli = { kind: "host-cli" } as unknown as NonNullable<SnapshotConversationView["nativeCli"]>;
		expect(
			projectConversationView({
				conv: conv(),
				hostView: hostView({ nativeCli: hostCli }),
				kernelNativeCli: kernelCli,
				plan: null,
			}).nativeCli,
		).toBe(hostCli);
	});

	it("宿主投影的其余字段原样透传（只覆盖约定的那几项）", () => {
		const view = projectConversationView({
			conv: conv(),
			hostView: hostView({ errorMessage: "boom", permission: "ask", thinkingLevel: "high" }),
			plan: null,
		});
		expect(view).toMatchObject({ errorMessage: "boom", permission: "ask", thinkingLevel: "high" });
	});
});
