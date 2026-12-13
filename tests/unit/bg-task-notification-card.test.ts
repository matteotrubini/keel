// @vitest-environment jsdom
/**
 * 聊天里不再出现原始 `<background-task-notification>` 正文（issue #1061）：
 * 插件投递的 custom 消息必须渲染成结构化通知卡 —— 任务名 / 状态 / 输出文件可读，
 * 给模型看的 XML 标签一个都不许漏到界面上。
 *
 * keel 自己的通知（`jobExitNotice()`）是**另一种正文**：`[Background job …]` + `details.job`。
 * 它同样必须走卡片 —— 否则 20 行日志尾巴会原样摊在对话里（用户看到的就是一屏 vitest 输出）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { jobExitNotice } from "../../server/core/runtime/bg-job-notice.js";
import { Message } from "../../web/src/components/Message.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage } from "../../web/src/types.js";

/** 形状原语：谁能把「载荷」认成「任务」，就是谁的职责。多一处就多一套判据。 */
const SHAPE_PRIMITIVES = [
	"bgTaskEntriesFromDetails(",
	"bgTaskEntriesFromNotice(",
	"bgTaskFromJobRow(",
	"bgTaskFromSnapshot(",
	"parseBgTaskNotification(",
] as const;

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function webSources(dir = join(root, "web", "src")): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return webSources(path);
		return /\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

const NOTIFICATION = [
	"<background-task-notification>",
	"  <task-id>b1a2b3c4</task-id>",
	"  <task-name>build web</task-name>",
	"  <status>completed</status>",
	"  <exit-code>0</exit-code>",
	"  <output-file>/repo/.pi/tasks/s1-b1a2b3c4.output</output-file>",
	"  <summary>Background task &quot;build web&quot; completed</summary>",
	"  <guidance>Do not call bg_status to reconfirm.</guidance>",
	"</background-task-notification>",
].join("\n");

const message = {
	id: "custom-1",
	role: "custom",
	customType: "background-task-notification",
	content: [{ type: "text", text: NOTIFICATION }],
	details: {
		id: "b1a2b3c4",
		name: "build web",
		command: "npm run build",
		status: "completed",
		outputPath: "/repo/.pi/tasks/s1-b1a2b3c4.output",
		cwd: "/repo",
		startTime: 1_000,
		endTime: 2_000,
		exitCode: 0,
		bytesWritten: 12,
		isAgent: false,
		surviveReload: false,
		notified: true,
		notifyOnCompletion: true,
		triggerOnCompletion: true,
	},
	timestamp: 2_000,
} as unknown as UiMessage;

function renderMessage(msg: UiMessage = message) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(Message, {
					message: msg,
					toolResults: new Map(),
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					streaming: false,
					isLast: false,
				}),
			),
		);
	});
	return {
		container,
		cleanup: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
}

describe("后台任务完成通知卡", () => {
	it("渲染结构化卡片，原始 XML 标签一个都不漏到界面", () => {
		const { container, cleanup } = renderMessage();
		try {
			const text = container.textContent ?? "";
			expect(text).not.toContain("<background-task-notification>");
			expect(text).not.toContain("<task-id>");
			expect(text).not.toContain("</background-task-notification>");
			expect(text).not.toContain("<guidance>");
			// 卡片里该有的：任务名、任务 id、状态、输出文件路径。
			expect(text).toContain("build web");
			expect(text).toContain("b1a2b3c4");
			expect(text).toContain("/repo/.pi/tasks/s1-b1a2b3c4.output");
			expect(container.querySelector(".bgn")?.getAttribute("data-bg-task-id")).toBe("b1a2b3c4");
			expect(container.querySelector(".bgn-status")?.textContent).toBe("completed");
		} finally {
			cleanup();
		}
	});

	it("展开才显示 summary/guidance 原文", () => {
		const { container, cleanup } = renderMessage();
		try {
			expect(container.querySelector(".bgn-detail")).toBeNull();
			const toggle = container.querySelector<HTMLButtonElement>(".bgn-toggle");
			expect(toggle).not.toBeNull();
			act(() => toggle!.click());
			const detail = container.querySelector(".bgn-detail");
			expect(detail?.textContent).toContain('Background task "build web" completed');
			expect(detail?.textContent).toContain("Do not call bg_status to reconfirm.");
		} finally {
			cleanup();
		}
	});

	it("keel 自己的终态通知（details.job + 纯文本正文）也走卡片，日志尾巴不进对话", () => {
		// 用服务端真发的那份载荷，不手写对象：形状一漂这里就红。
		const notice = jobExitNotice(
			{
				id: "mxa6a843301",
				command: "npx vitest run 2>&1 | tail -40",
				clientId: "cl-1",
				since: 1_000,
				state: "exited",
				reason: "exit",
				exitCode: 0,
				logPath: "/Users/c/Library/Application Support/keel-agent/data/bg-tasks/mxa6a843301.output",
			},
			["\u2713 tests/unit/a.test.ts > a > b 6.61s", "\u2713 tests/unit/c.test.ts > c > d 4.75s"].join("\n"),
		);
		const { container, cleanup } = renderMessage({
			id: "custom-2",
			role: "custom",
			customType: "background-task-notification",
			content: [{ type: "text", text: notice.text }],
			details: notice.details,
			timestamp: 2_000,
		} as unknown as UiMessage);
		try {
			const text = container.textContent ?? "";
			// 正文（命令、日志尾巴）一个字都不许摊在对话里。
			expect(text).not.toContain("Last output:");
			expect(text).not.toContain("tests/unit/a.test.ts");
			expect(text).not.toContain("[Background job");
			// 该有的：卡片本体 + 任务 id + 状态 + 日志路径。
			expect(container.querySelector(".bgn")?.getAttribute("data-bg-task-id")).toBe("mxa6a843301");
			expect(container.querySelector(".bgn-status")?.textContent).toBe("completed");
			expect(text).toContain("mxa6a843301.output");
		} finally {
			cleanup();
		}
	});

	it("聊天卡只走「一条消息 → 条目」的单源（不准自己再解析载荷）", () => {
		// 判据是**载荷形状**：`details.job` / `details.jobs` / 老插件 `details.task` 与正文兜底
		// 只在 `bgTaskEntriesFromMessage()` 里分派一次（实现在 `bg-task-notification.ts`）。
		// 卡片自己解析时 keel 的 `details.job` 认不出，日志尾巴就整段摊出来（本文件第三条用例）。
		const source = readFileSync(join(root, "web", "src", "components", "Message.tsx"), "utf8");
		expect(source).toContain("bgTaskEntriesFromMessage(");
		for (const primitive of SHAPE_PRIMITIVES) expect(source).not.toContain(primitive);
	});

	it("形状分派只住在 bg-task-notification.ts（聊天卡 / 面板 / 簇卡片都不许自己判一次）", () => {
		// 只有这两个模块可以碰形状原语：归一模块（唯一实现）+ 派生模块（选哪份载荷进派生）。
		const allowed = new Set(["web/src/bg-task-notification.ts", "web/src/bg-task-registry.ts"]);
		const offenders: string[] = [];
		for (const file of webSources()) {
			const rel = file
				.slice(root.length + 1)
				.split("\\")
				.join("/");
			if (allowed.has(rel)) continue;
			const source = readFileSync(file, "utf8");
			for (const primitive of SHAPE_PRIMITIVES) if (source.includes(primitive)) offenders.push(`${rel} (${primitive})`);
		}
		expect(
			offenders,
			`请改调 bgTaskEntriesFromMessage() / bgTaskEntriesFromToolResult()：\n${offenders.join("\n")}`,
		).toEqual([]);
	});
});
