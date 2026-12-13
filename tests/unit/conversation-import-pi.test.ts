/**
 * pi 导入源的守卫：扫候选 → 解析成 UI 消息。
 *
 * 解析器就住在 `engines/pi.ts`（pi 的格式是宿主侧知识，引擎不该认识它）；用真文件跑：
 * pi 的目录布局（按项目分桶）+ schema v3 逐行 JSON 都在 fixture 里复现，重点守四件事——
 * 没有 cwd 的会话不导入（keel 对话必须落到工作区）、坏尾行不影响整份历史、
 * schema 版本不认识就跳过（列表不炸、读取报错）、消息映射（tool_call / toolResult）正确。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { piImportSource, UnsupportedPiSessionError } from "../../server/conversation-import/engines/pi.js";
import { IMPORT_ENGINES, isImportEngineId } from "../../server/conversation-import/index.js";

const lines = (sessionId: string, cwd: string): string =>
	[
		JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-02-01T10:00:00.000Z", cwd }),
		JSON.stringify({ type: "model_change", id: "m0", parentId: null, provider: "x", modelId: "m" }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: "m0",
			timestamp: "2026-02-01T10:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "把 a.ts 里的 bug 修掉" }] },
		}),
		JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-02-01T10:00:02.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "先读文件" },
					{ type: "tool_call", callId: "call-1", name: "read", arguments: { path: "a.ts" } },
				],
				stopReason: "toolUse",
			},
		}),
		JSON.stringify({
			type: "message",
			id: "m3",
			parentId: "m2",
			timestamp: "2026-02-01T10:00:03.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "export const a = 1;" }],
			},
		}),
		JSON.stringify({
			type: "message",
			id: "m4",
			parentId: "m3",
			timestamp: "2026-02-01T10:00:04.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "改好了：a 常量替换掉了。" }], stopReason: "stop" },
		}),
	].join("\n");

describe("pi conversation import", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-import-"));
		process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
	});

	afterEach(() => {
		delete process.env.PI_CODING_AGENT_SESSION_DIR;
		rmSync(dir, { recursive: true, force: true });
	});

	it("is registered as an import engine", () => {
		expect(IMPORT_ENGINES).toContain("pi");
		expect(isImportEngineId("pi")).toBe(true);
		expect(piImportSource.available()).toBe(true);
	});

	it("lists project-bucketed sessions and reads them back as UI messages", async () => {
		const bucket = join(dir, "sessions", "--D--repo--");
		mkdirSync(bucket, { recursive: true });
		writeFileSync(join(bucket, "2026-02-01T10-00-00-000Z_pi-abc.jsonl"), `${lines("pi-abc", "/repo")}\n`, "utf8");
		// 坏尾行（pi 正在写）+ 没有 cwd 的会话：前者照常导入，后者跳过。
		writeFileSync(
			join(bucket, "2026-02-02T10-00-00-000Z_pi-broken.jsonl"),
			`${lines("pi-broken", "/repo")}\n{"type":"message","id":"cut"`,
			"utf8",
		);
		writeFileSync(
			join(bucket, "2026-02-03T10-00-00-000Z_pi-nocwd.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "pi-nocwd" })}\n`,
			"utf8",
		);
		// 版本不认识：列表里跳过（不炸），单独读取时报错。
		const newerFile = join(bucket, "2026-02-04T10-00-00-000Z_pi-v99.jsonl");
		writeFileSync(newerFile, `${lines("pi-v99", "/repo").replace('"version":3', '"version":99')}\n`, "utf8");

		const candidates = await piImportSource.list(10);
		expect(candidates.map((candidate) => candidate.externalId).sort()).toEqual(["pi-abc", "pi-broken"]);
		await expect(
			piImportSource.read({ engine: "pi", externalId: "pi-v99", sourcePath: newerFile } as never),
		).rejects.toBeInstanceOf(UnsupportedPiSessionError);
		const abc = candidates.find((candidate) => candidate.externalId === "pi-abc")!;
		expect(abc.engine).toBe("pi");
		expect(abc.cwd).toBe("/repo");
		expect(abc.title).toContain("把 a.ts 里的 bug 修掉");

		const messages = await piImportSource.read(abc);
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		const [user, assistant, toolResult] = messages;
		expect((user!.content[0] as { text: string }).text).toContain("修掉");
		expect(assistant!.content.map((block) => block.type)).toEqual(["thinking", "toolCall"]);
		expect(toolResult).toMatchObject({ toolCallId: "call-1", isError: false });
		expect((toolResult!.content[0] as { text: string }).text).toContain("export const a = 1;");
	});
});
