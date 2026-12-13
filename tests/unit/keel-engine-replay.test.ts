/**
 * 重放等价守卫（不变量 6）：同一份事件日志重放，得到与实时运行**同一份**消息投影与计量读数。
 *
 * 为什么要有：恢复 / 分叉 / 压缩 / 编辑如果各有各的「怎么把日志变成消息」实现，就会出现
 * 「同一个日志两种解释」——离线看到的历史和跑起来的样子不一样，而且只能靠人眼发现。
 * 现在投影只有一个纯函数（`projectMessages`），本守卫把它钉在实时运行上。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	PiAiTransport,
	PluginHost,
	SessionMeter,
	Transcript,
	projectMessages,
	type CoreMessage,
	type TranscriptEntry,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";

describe("重放等价：日志 → 消息投影只有一个实现", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-replay-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function user(text: string, timestamp = 1): CoreMessage {
		return { role: "user", content: text, timestamp };
	}

	function assistant(text: string, timestamp = 2, usage?: CoreMessage extends never ? never : any): CoreMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			...(usage ? { usage } : {}),
			timestamp,
		} as CoreMessage;
	}

	function branchOf(entries: TranscriptEntry[], leafId?: string): TranscriptEntry[] {
		const byId = new Map(entries.map((e) => [e.id, e]));
		const out: TranscriptEntry[] = [];
		let cur: string | undefined = leafId ?? entries[entries.length - 1]?.id;
		while (cur) {
			const entry = byId.get(cur);
			if (!entry) break;
			out.push(entry);
			cur = entry.parentId ?? undefined;
		}
		return out.reverse();
	}

	it("压缩投影：摘要替代历史、`keepFromId` 起保留、压缩点之后的原样接上", () => {
		const entries: TranscriptEntry[] = [
			{ type: "message", id: "m1", parentId: null, message: user("one"), timestamp: 1 },
			{ type: "message", id: "m2", parentId: "m1", message: assistant("two"), timestamp: 2 },
			{ type: "message", id: "m3", parentId: "m2", message: user("three"), timestamp: 3 },
			{ type: "compaction", id: "c1", parentId: "m3", summary: "so far", keepFromId: "m2", timestamp: 4 },
			{ type: "message", id: "m4", parentId: "c1", message: user("four"), timestamp: 5 },
		];
		const projected = projectMessages(branchOf(entries));
		// keepFromId = 保留段起点：m2 起（含 m3）都在保留段里，压缩点之后的 m4 原样接上。
		expect(projected.map((m) => (typeof m.content === "string" ? m.content : "[blocks]"))).toEqual([
			"[Conversation Summary]\nso far",
			"[blocks]",
			"three",
			"four",
		]);
	});

	it("多次压缩只认最近一次；没有 keepFromId 就只剩摘要 + 之后的条目", () => {
		const entries: TranscriptEntry[] = [
			{ type: "message", id: "m1", parentId: null, message: user("one"), timestamp: 1 },
			{ type: "compaction", id: "c1", parentId: "m1", summary: "first", keepFromId: "m1", timestamp: 2 },
			{ type: "message", id: "m2", parentId: "c1", message: user("two"), timestamp: 3 },
			{ type: "compaction", id: "c2", parentId: "m2", summary: "second", keepFromId: null, timestamp: 4 },
			{ type: "message", id: "m3", parentId: "c2", message: user("three"), timestamp: 5 },
		];
		const texts = projectMessages(branchOf(entries)).map((m) => (typeof m.content === "string" ? m.content : ""));
		expect(texts).toEqual(["[Conversation Summary]\nsecond", "three"]);
	});

	it("`custom` 条目不影响投影；投影是纯函数（两次调用逐字节相同）", async () => {
		const transcript = Transcript.inMemory({ sessionId: "s1" });
		await transcript.appendMessage(user("hello", 10));
		await transcript.appendCustom("note", { any: "thing" });
		await transcript.appendMessage(assistant("hi", 11));

		const first = JSON.stringify(transcript.getActiveMessages());
		const second = JSON.stringify(transcript.getActiveMessages());
		expect(first).toBe(second);
		expect(first).toContain("hello");
		expect(first).not.toContain("thing");
	});

	it("实时运行与「从盘上重放」逐字节相同（含计量读数）", async () => {
		const faux = fauxProvider({ provider: "faux-replay", models: [{ id: "m1", name: "Faux Replay" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const transport = new PiAiTransport({ models });
		faux.setResponses([fauxAssistantMessage("answer one"), fauxAssistantMessage("answer two")]);

		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const file = join(workspace, "transcripts", "s1.jsonl");
		const transcript = await Transcript.create(file, { sessionId: "s1", cwd: workspace });
		const session = new AgentSession({ host, model: { provider: "faux-replay", id: "m1" }, transcript });
		await session.submit("hello");
		await session.submit("again");

		// 实时侧：内存里的消息 + 计量快照。
		const live = JSON.stringify(session.getMessages());
		const liveSnapshot = session.meter.getSnapshot();
		transcript.release();
		await session.dispose();

		// 重放侧：从同一个文件重新打开，投影 + 计量读数必须一致。
		const reopened = await Transcript.open(file);
		const replayed = JSON.stringify(reopened.getActiveMessages());
		expect(replayed).toBe(live);

		// 计量读数必须是真的数值（否则 null === null 会让这条断言变成摆设）。
		expect(liveSnapshot.contextTokens).toBeGreaterThan(0);
		// 真实用量：带 sessionId 的请求会被 provider 记到 cache 计数里（faux 模拟提示缓存），
		// 所以这里断言「四类 token 之和」而不是只看 input。
		const billed = liveSnapshot.tokens.input + liveSnapshot.tokens.cacheRead + liveSnapshot.tokens.cacheWrite;
		expect(billed).toBeGreaterThan(0);
		expect(liveSnapshot.tokens.output).toBeGreaterThan(0);
		const meter = new SessionMeter();
		meter.restoreFromMessages(reopened.getActiveMessages(), liveSnapshot.contextWindow);
		expect(meter.getSnapshot().contextTokens).toBe(liveSnapshot.contextTokens);
		expect(meter.getSnapshot().tokens).toEqual(liveSnapshot.tokens);
		reopened.release();

		await host.dispose();
	});

	it("分叉重放：分叉文件里的分支与源分支到该叶为止的投影一致", async () => {
		const source = Transcript.inMemory({ sessionId: "src" });
		const m1 = await source.appendMessage(user("one", 1));
		const m2 = await source.appendMessage(assistant("two", 2));
		const m3 = await source.appendMessage(user("three", 3));
		expect(m3).toBeDefined();

		const forkFile = join(workspace, "fork.jsonl");
		const forked = await source.fork(m2.id, forkFile);
		expect(JSON.stringify(forked.getActiveMessages())).toBe(
			JSON.stringify(projectMessages(source.getBranchPath(m2.id))),
		);
		expect(JSON.stringify(forked.getActiveMessages())).not.toContain("three");

		// 分叉是可续写的：追加之后投影跟着长，源不变。
		await forked.appendMessage(user("forked", 4));
		expect(JSON.stringify(forked.getActiveMessages())).toContain("forked");
		expect(JSON.stringify(source.getActiveMessages())).not.toContain("forked");
		expect(JSON.stringify(source.getActiveMessages())).toContain("three");
		forked.release();
		void m1;
	});
});
