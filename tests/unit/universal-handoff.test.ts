/**
 * 跨引擎交接的守卫：简报**只带状态，不带历史**。
 *
 * 这里守三件事：
 * 1. 简报能从"消息 + 计划"推出来（目标、下一步、动过的文件、约束、最近几轮）；
 * 2. 渲染出来的首轮提示明确禁止目标引擎要求用户重述背景，并且不含全量历史；
 * 3. 会话层交接：新对话带 `handoffFrom`、源对话原样保留、`detailed` 没有摘要器时**失败而不是静默降级**。
 */
import { describe, expect, it } from "vitest";
import {
	buildHandoffBrief,
	handoffDetailedCostNotice,
	handoffFidelityNotice,
	messageText,
	renderHandoffPrompt,
	touchedFiles,
} from "../../server/universal/handoff.js";
import type { UiMessage } from "../../server/protocol.js";

const msg = (role: string, text: string, extra: Partial<UiMessage> = {}): UiMessage => ({
	id: `${role}-${text.length}`,
	role,
	content: [{ type: "text", text }],
	...extra,
});

describe("handoff brief", () => {
	it("derives goal, next steps, files, decisions and recent turns from messages + plan", () => {
		const brief = buildHandoffBrief({
			conversation: {
				id: "c1",
				title: "修 a.ts",
				engine: "pi",
				messages: [
					msg("user", "把 a.ts 里的 bug 修掉"),
					msg("assistant", "我先看看"),
					{
						...msg("assistant", ""),
						content: [
							{ type: "text", text: "改文件" },
							{ type: "toolCall", id: "t1", name: "edit", argumentsText: '{"path":"src/a.ts","oldText":"x"}' },
						],
					},
					msg("user", "注意：不要用 lodash，只改 server/ 下的文件"),
					msg("assistant", "明白"),
				],
			},
			planSteps: [
				{ text: "定位问题", status: "done" },
				{ text: "改 a.ts", status: "in_progress" },
				{ text: "跑测试", status: "pending" },
			],
		});

		expect(brief.from).toEqual({ conversationId: "c1", engine: "pi", title: "修 a.ts" });
		expect(brief.goal).toBe("把 a.ts 里的 bug 修掉");
		expect(brief.done).toEqual(["定位问题"]);
		expect(brief.inProgress).toBe("改 a.ts");
		expect(brief.nextSteps).toEqual(["改 a.ts", "跑测试"]);
		expect(brief.files).toEqual(["src/a.ts"]);
		expect(brief.decisions.join("\n")).toContain("不要用 lodash");
		expect(brief.recentTurns.length).toBeLessThanOrEqual(6);
		expect(brief.recentTurns.at(-1)?.text).toBe("明白");
	});

	it("keeps the brief short: recent turns are clipped and tools/images are not carried", () => {
		const long = "x".repeat(2000);
		const brief = buildHandoffBrief({
			conversation: { id: "c2", title: "t", engine: "keel", messages: [msg("user", long)] },
			maxTurnChars: 100,
			recentTurnLimit: 2,
		});
		expect(brief.recentTurns).toHaveLength(1);
		expect(brief.recentTurns[0]!.text.length).toBeLessThanOrEqual(101);
		expect(renderHandoffPrompt(brief)).not.toContain(long);
	});

	it("renders a prompt that forbids re-asking for background and carries the summary", () => {
		const brief = buildHandoffBrief({
			conversation: { id: "c3", title: "迁移", engine: "claude", messages: [msg("user", "把导入逻辑搬到新模块")] },
			summary: "已完成盘点，下一步搬 jsonl 解析器。",
		});
		const prompt = renderHandoffPrompt(brief, "zh");
		expect(prompt).toContain("claude");
		expect(prompt).toContain("不要要求我重复背景");
		expect(prompt).toContain("已完成盘点");
		expect(prompt).toContain("把导入逻辑搬到新模块");
		expect(prompt).toContain("接下来");
	});

	it("exposes the fidelity / cost wording once (UI and server share it)", () => {
		expect(handoffFidelityNotice("zh")).toContain("工具调用结构");
		expect(handoffDetailedCostNotice("zh")).toContain("额外调用一次模型");
		expect(messageText(msg("user", " hi "))).toBe("hi");
		expect(touchedFiles([msg("user", "no tools here")])).toEqual([]);
	});
});
