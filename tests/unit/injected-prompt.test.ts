import { describe, expect, it } from "vitest";
import { MarkerService, type MarkerHost } from "../../server/marker-service.js";
import type { ClientStateStore } from "../../server/client-state.js";
import {
	cleanTranscriptSessionName,
	cleanTranscriptUserText,
	isInjectedPromptText,
	stripInjectedPromptPreamble,
} from "../../server/core/runtime/injected-prompt.js";
import { stripPromptPreamble as importStripPreamble } from "../../server/conversation-import/messages.js";
import { stripPromptPreamble as conversationPackageStrip } from "../../server/core/conversation/text.js";

function createMarkerService() {
	const host: MarkerHost = {
		clientId: "c1",
		stateStore: {
			getMarkerSettings: () => ({ disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		} as unknown as ClientStateStore,
		emit: () => {},
		isDisposed: () => false,
		getActiveConversationId: () => "conv-1",
		getSessionManager: () => undefined,
		renameConversation: () => {},
		refreshMarkers: () => {},
		lang: () => "en",
	};
	return new MarkerService(host);
}

/** 宿主真正注入的那段话（生成方 `MarkerService.buildGuidance`），不是手抄的 fixture。 */
const guidance = createMarkerService().buildGuidance();

describe("注入横幅不是用户说的话", () => {
	it("生成方与识别方对得上：横幅去掉后只剩用户真写的那句", () => {
		expect(guidance).toContain("Inline Markers");
		expect(stripInjectedPromptPreamble(`${guidance}\n\n你好`)).toBe("你好");
		expect(cleanTranscriptUserText(`${guidance}\n\n你好`)).toBe("你好");
	});

	it("引擎把首条消息截断成会话名时，这种名字救不回来，只能丢掉", () => {
		// pi / pi-acp 取首条用户消息前 80 字符当标题，换行被压成空格。
		const truncated = `${guidance}\n\n你好`.replace(/\s+/g, " ").trim().slice(0, 80);
		expect(truncated).not.toContain("你好");
		expect(cleanTranscriptSessionName(truncated)).toBeUndefined();
	});

	it("真实标题不受影响", () => {
		expect(cleanTranscriptSessionName("  你好  ")).toBe("你好");
		expect(cleanTranscriptSessionName("")).toBeUndefined();
		expect(cleanTranscriptSessionName(undefined)).toBeUndefined();
		expect(cleanTranscriptUserText("你好")).toBe("你好");
	});

	it("注入的上下文块整段都不算用户内容", () => {
		expect(isInjectedPromptText("<system-reminder>hi</system-reminder>")).toBe(true);
		expect(cleanTranscriptUserText("<environment_context>cwd=/p</environment_context>")).toBe("");
		expect(isInjectedPromptText("你好")).toBe(false);
	});

	it("每轮追加的认领 / 并行简报不算用户内容（claimBriefingText）", () => {
		const briefing =
			'[Parallel runs] 1 active: "顶部后台任务里已完成的任务为什么不自动清理". Claim target paths before editing; 与它并行。';
		expect(cleanTranscriptUserText(`你好\n\n${briefing}`)).toBe("你好");
		const claims =
			'[Parallel claims] 2 path(s) here are claimed by other conversations (advisory):\n- server/a.ts — "别的对话"';
		expect(cleanTranscriptUserText(`继续把\n\n${claims}`)).toBe("继续把");
		// 整条都是简报 = 这句不是人说的。
		expect(cleanTranscriptUserText(briefing)).toBe("");
		// 引用一段（后面还跟着真正文）不当简报切掉。
		const quoted = `看一下这个日志：\n${briefing}\n然后告诉我怎么办`;
		expect(cleanTranscriptUserText(quoted)).toBe(quoted);
	});

	it("skill 注入块后才是人话（formatPromptWithSkills）", () => {
		const withSkill = [
			"[Skill: beautiful-article]",
			"把素材编辑成单文件 HTML。",
			"",
			"[User Prompt]",
			"把这篇做成网页",
		];
		expect(cleanTranscriptUserText(withSkill.join("\n"))).toBe("把这篇做成网页");
		// 没有 skill 块在前时，用户自己写的 `[User Prompt]` 不能被吃掉。
		expect(cleanTranscriptUserText("说明一下 [User Prompt] 是什么意思")).toBe("说明一下 [User Prompt] 是什么意思");
	});

	it("同一口径不许分叉：导入侧与对话包的横幅清洗必须与这里一致", () => {
		const samples = [
			`${guidance}\n\n真实用户请求`,
			`  ${guidance}\r\n\r\n真实用户请求`,
			"你好",
			"────────── Inline Markers ──────────\n没有收尾横线的半截横幅",
		];
		for (const sample of samples) {
			expect(importStripPreamble(sample)).toBe(stripInjectedPromptPreamble(sample));
			expect(conversationPackageStrip(sample)).toBe(stripInjectedPromptPreamble(sample));
		}
	});
});
