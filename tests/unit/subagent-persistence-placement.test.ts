import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Conversation } from "../../server/core/runtime/kernel/conversation/index.js";
import {
	dispatchedConversationOf,
	isDraftEphemeral,
	isRunKind,
} from "../../server/core/runtime/kernel/conversation/index.js";
import { transcriptPlacementOf } from "../../server/core/runtime/domains/sessions/placement.js";
import { conversationRowKind } from "../../server/core/runtime/conversation-rows.js";

/**
 * #1135 守卫：**「转录写不写、写哪里」只由对话自己的事实决定**。
 *
 * 老 bug 的形态是「工厂忘了传 `persist`」→ 会话落到项目历史目录 → 左栏多出一条子代理转录。
 * 现在判定收敛成两个纯函数（`dispatchedConversationOf` / `transcriptPlacementOf`），
 * 调用点传什么不参与放置判定；这组用例把它们钉住。
 */

function conv(init: {
	kind: "user" | "subagent" | "child" | "bot";
	ephemeral?: boolean;
	sessionFile?: string;
	botId?: string;
	parentId?: string;
}): Conversation {
	return new Conversation({
		id: "c-1",
		clientId: "client-1",
		cwd: "/work",
		createdAt: 1,
		title: "t",
		kind: init.kind,
		...(init.ephemeral ? { ephemeral: true } : {}),
		...(init.sessionFile ? { sessionFile: init.sessionFile } : {}),
		...(init.botId ? { botId: init.botId } : {}),
		...(init.parentId ? { parentId: init.parentId } : {}),
	});
}

describe("#1135 · 派发意图 → 对话身份（唯一映射点）", () => {
	it("`persist` 缺省 = 一次性子代理（不落盘），true = 派生普通对话（落盘）", () => {
		expect(dispatchedConversationOf(undefined)).toEqual({ kind: "subagent", ephemeral: true });
		expect(dispatchedConversationOf(false)).toEqual({ kind: "subagent", ephemeral: true });
		expect(dispatchedConversationOf(true)).toEqual({ kind: "child", ephemeral: false });
	});

	it("「运行」包含派生对话：账本/家谱/并发只认这个谓词", () => {
		expect(isRunKind("subagent")).toBe(true);
		expect(isRunKind("child")).toBe(true);
		expect(isRunKind("user")).toBe(false);
		expect(isRunKind("bot")).toBe(false);
	});

	it("「临时对话」是用户草稿概念，派发出去的一次性运行不是草稿", () => {
		expect(isDraftEphemeral("user", true)).toBe(true);
		expect(isDraftEphemeral("subagent", true)).toBe(false);
		expect(isDraftEphemeral("child", false)).toBe(false);
	});
});

describe("#1135 · 转录放置单源", () => {
	it("一次性子代理：开在内存里，一条 `.jsonl` 都不写", () => {
		expect(transcriptPlacementOf(conv({ kind: "subagent", ephemeral: true }))).toEqual({ kind: "memory" });
	});

	it("派生普通对话：落项目会话目录（= 用户看到的历史）", () => {
		expect(transcriptPlacementOf(conv({ kind: "child", parentId: "p1" }))).toEqual({ kind: "dir" });
	});

	it("用户对话：项目会话目录", () => {
		expect(transcriptPlacementOf(conv({ kind: "user" }))).toEqual({ kind: "dir" });
	});

	it("Bot 私聊：独立目录（仍是同一个判定点，不是 `SessionRegistry` 里的另一个 if）", () => {
		const root = mkdtempSync(join(tmpdir(), "keel-placement-"));
		try {
			const placement = transcriptPlacementOf(conv({ kind: "bot", botId: "b1" }), {
				botSessionDir: (botId) => join(root, "bot-sessions", botId),
			});
			expect(placement).toEqual({ kind: "dir", dir: join(root, "bot-sessions", "b1") });
			// 宿主没给 bot 目录 = 退回项目会话目录，别落到凭空编出来的路径上。
			expect(transcriptPlacementOf(conv({ kind: "bot", botId: "b1" }))).toEqual({ kind: "dir" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("已有转录永远按文件打开（内存标记不能把历史吞掉）", () => {
		expect(transcriptPlacementOf(conv({ kind: "user", ephemeral: true, sessionFile: "/work/a.jsonl" }))).toEqual({
			kind: "dir",
		});
	});
});

describe("#1135 · 左栏行归属：`parentId` 是树边，不是身份", () => {
	it("一次性子代理自占一行（它不会有历史行）", () => {
		expect(conversationRowKind({ isSubagent: true, hasHistoryRow: false })).toBe("open");
	});

	it("派生的普通对话落盘后交给历史行（不因「有父对话」被钉在运行列表）", () => {
		expect(conversationRowKind({ hasHistoryRow: true })).toBe("history");
	});

	it("子代理转正即成派生对话：不再以子代理身份留在左栏（没有第三态）", () => {
		const promoted = conv({ kind: "subagent", ephemeral: true, parentId: "p1" });
		expect(promoted.ephemeral).toBe(true);
		promoted.promoteToConversation();
		expect(promoted.ephemeral).toBe(false);
		expect(promoted.meta.kind).toBe("child");
		// 仍是「运行」：账本 / `get_result` / `wait_all` 不断。
		expect(promoted.isRun).toBe(true);
	});

	it("派生对话运行中仍然自占一行", () => {
		expect(conversationRowKind({ isStreaming: true, hasHistoryRow: true })).toBe("open");
	});
});
