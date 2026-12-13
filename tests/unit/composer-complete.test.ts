import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMPOSER_COMPLETE_PROMPT,
	mergeComposerCompleteSettings,
	normalizeComposerCompleteSettings,
} from "../../server/core/runtime/composer-complete-settings.js";
import {
	buildComposerCompletePromptParts,
	parseComposerCompleteRequest,
	sanitizeCompletionSuffix,
} from "../../server/composer-complete.js";

describe("composer-complete settings", () => {
	it("uses sensible defaults with auto-completion enabled", () => {
		const normalized = normalizeComposerCompleteSettings({});
		expect(normalized.composerCompleteEnabled).toBe(true);
		expect(normalized.composerCompleteModel).toBeNull();
		expect(normalized.composerCompleteMinChars).toBe(2);
		expect(normalized.composerCompleteAutoContinue).toBe(false);
		expect(normalized.composerCompletePrompt).toBe(DEFAULT_COMPOSER_COMPLETE_PROMPT);
		expect(normalized.composerCompleteReference).toBe("");
		expect(normalized.composerCompleteContextScope).toBe("recent");
		expect(normalized.composerCompleteWorkspaceContext).toBe(true);
	});

	it("validates model format and resets blank prompt to default", () => {
		const merged = mergeComposerCompleteSettings(
			{},
			{
				composerCompleteModel: "invalid-model",
				composerCompleteMinChars: 99,
				composerCompletePrompt: "   ",
				composerCompleteContextScope: "last_assistant",
				composerCompleteReference: "Use TypeScript strict mode.",
			},
		);
		expect(merged.composerCompleteModel).toBeNull();
		expect(merged.composerCompleteMinChars).toBe(20);
		expect(mergeComposerCompleteSettings({}, { composerCompleteMinChars: 0 }).composerCompleteMinChars).toBe(0);
		expect(mergeComposerCompleteSettings({}, { composerCompleteMinChars: -5 }).composerCompleteMinChars).toBe(0);
		expect(merged.composerCompletePrompt).toBe(DEFAULT_COMPOSER_COMPLETE_PROMPT);
		expect(merged.composerCompleteContextScope).toBe("last_assistant");
		expect(merged.composerCompleteReference).toBe("Use TypeScript strict mode.");
	});
});

describe("composer-complete request & prompt building", () => {
	it("rejects empty or invalid payloads and accepts whitespace input", () => {
		expect(() => parseComposerCompleteRequest(null)).toThrow();
		expect(() => parseComposerCompleteRequest({ input: "" })).toThrow();
		expect(() => parseComposerCompleteRequest({ input: "hello", extra: 1 })).toThrow();
		expect(parseComposerCompleteRequest({ input: " " }).input).toBe(" ");
	});

	it("builds prompt parts honoring context scope, workspace context, and reference", () => {
		const req = parseComposerCompleteRequest({
			input: "帮我重构",
			conversationMessages: [
				{ role: "user", content: "看看这个文件" },
				{ role: "assistant", content: "这个文件结构比较乱。" },
			],
			workspaceContext: {
				cwd: "/repo/app",
				attachments: ["index.ts"],
			},
		});
		const settings = normalizeComposerCompleteSettings({
			composerCompleteContextScope: "last_assistant",
			composerCompleteWorkspaceContext: true,
			composerCompleteReference: "偏好函数式编程",
		});
		const parts = buildComposerCompletePromptParts(req, settings);
		expect(parts.userPrompt).toContain("助手: 这个文件结构比较乱。");
		expect(parts.userPrompt).not.toContain("看看这个文件");
		expect(parts.userPrompt).toContain("/repo/app");
		expect(parts.userPrompt).toContain("index.ts");
		expect(parts.userPrompt).toContain("偏好函数式编程");
		expect(parts.userPrompt).toContain("帮我重构");
	});

	it("sanitizes duplicated prefix from model output", () => {
		expect(sanitizeCompletionSuffix("帮我", "帮我写个单元测试")).toBe("写个单元测试");
		expect(sanitizeCompletionSuffix("hello", "\n world")).toBe(" world");
		expect(sanitizeCompletionSuffix("hello", "   ")).toBe("");
	});
});
