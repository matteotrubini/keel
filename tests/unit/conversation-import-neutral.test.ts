/**
 * 中性 JSONL 导入的守卫：导出件能被**真的导入回来**（不只是能解析）。
 *
 * 这条链路的意义：`复制为 Markdown` 给人看，`导出 JSONL → 导入` 给"换机器 / 换引擎"用，
 * 全程不依赖任何引擎的私有存储。守三件事：
 * 1. 落库形状正确（新对话、`pendingContextRebuild`、无 `driverSessionId`）；
 * 2. 标题从首条用户消息来（没给标题时）；
 * 3. 空文本 / 超限 / 没有可读消息 → **明确报错**，不造空对话。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importNeutralTranscript, MAX_NEUTRAL_TEXT_BYTES } from "../../server/conversation-import/index.js";
import { renderConversationJsonl } from "../../server/conversation-import/export.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import type { UiMessage } from "../../server/protocol.js";

const conversation = {
	title: "修 a.ts",
	engine: "pi",
	cwd: "/repo",
	messages: [
		{ id: "u1", role: "user", content: [{ type: "text", text: "把 a.ts 的 bug 修掉" }], timestamp: 100 },
		{
			id: "a1",
			role: "assistant",
			content: [{ type: "text", text: "改好了：a 常量替换掉了。" }],
			timestamp: 200,
		},
	] satisfies UiMessage[],
};

describe("neutral transcript import", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neutral-import-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("creates a conversation that will rebuild its context from local messages", async () => {
		const jsonl = renderConversationJsonl(conversation);
		const result = await importNeutralTranscript({ dataDir: dir, engine: "keel", cwd: dir, text: jsonl });
		expect(result.messages).toBe(2);
		expect(result.title).toContain("把 a.ts 的 bug 修掉");

		const store = new UniversalSessionStore(dir, "keel");
		const saved = store.listConversations(dir).find((conv) => conv.id === result.id);
		expect(saved).toBeTruthy();
		expect(saved?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		// 没有 driverSessionId：下一轮由宿主按本地消息重建上下文（与回滚后的路径同一条）。
		expect(saved?.driverSessionId).toBeUndefined();
		expect(saved?.pendingContextRebuild).toBe(true);
	});

	it("honours an explicit title and a damaged tail", async () => {
		const jsonl = `${renderConversationJsonl(conversation)}{"role":"assistant","text":"cut"`;
		const result = await importNeutralTranscript({
			dataDir: dir,
			engine: "keel",
			cwd: dir,
			text: jsonl,
			title: "我自己起的名",
		});
		expect(result.title).toBe("我自己起的名");
		expect(result.messages).toBe(2);
	});

	it("fails loudly instead of creating an empty conversation", async () => {
		await expect(importNeutralTranscript({ dataDir: dir, engine: "keel", cwd: dir, text: "" })).rejects.toThrow(
			/no readable messages/,
		);
		await expect(
			importNeutralTranscript({ dataDir: dir, engine: "keel", cwd: dir, text: '{"role":"martian","text":"x"}' }),
		).rejects.toThrow(/no readable messages/);
		await expect(
			importNeutralTranscript({
				dataDir: dir,
				engine: "keel",
				cwd: dir,
				text: "x".repeat(MAX_NEUTRAL_TEXT_BYTES + 1),
			}),
		).rejects.toThrow(/too large/);
	});
});
