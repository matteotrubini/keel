import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chunkMarkdownText } from "../../plugins/qq/markdown-chunks.mjs";
import activate, {
	checkCwdValid,
	extractQqText,
	mentionsBot,
	peerAccountId,
	QqBotBridge,
	stripInternalMarkers,
} from "../../plugins/qq/index.mjs";

describe("QQ 运行归属行为", () => {
	it.each([true, false])(
		"two members of one group keep concurrent rounds apart by runId (sessionId=%s)",
		async (withSessionId) => {
			let round = 0;
			// 按会话单元拆分：同一个群里的两个成员共用一个单元（accountId / conversationId 相同），
			// 但各自的投递键不同，因此归属必须靠 runId，而不是靠会话身份。
			const replyTarget = { groupOpenid: "g1", title: "研发群" };
			const chat = vi.fn(async (req: any) => ({
				conversationId: req.conversationId,
				clientId: `plugin:qq:${req.accountId}`,
				...(withSessionId ? { sessionId: "session:group:g1" } : {}),
				runId: `run:${req.text}`,
			}));
			const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
			const reply = vi.fn(async () => {});
			bridge.replyMessage = reply;
			const peers = ["a", "b"].map((peer) => bridge.sessionPeer(peer, replyTarget));
			try {
				for (round = 0; round < 2; round++) {
					await Promise.all(
						peers.map((peer, index) => bridge.driveAuthor(peer, `question:${round}:${index}`, replyTarget)),
					);
					expect(bridge.pendingRuns.size).toBe(2);
					expect([...bridge.pendingRuns.keys()].sort()).toEqual(peers.map((peer) => `peer:${peer}:0`).sort());
					const receipts = await Promise.all(chat.mock.results.slice(-2).map((result) => result.value));
					await Promise.all(
						receipts.map((identity, index) =>
							bridge.handleRunEvent({
								...identity,
								type: "message",
								message: { role: "assistant", content: `answer:${round}:${index}` },
							}),
						),
					);
					await Promise.all(
						receipts.reverse().map((identity) => bridge.handleRunEvent({ ...identity, type: "run_end" })),
					);
					expect(bridge.pendingRuns.size).toBe(0);
					expect(bridge.runIdIndex.size).toBe(0);
				}
				const accountId = peerAccountId("group:g1");
				const conversationId = peerAccountId("group:g1", 0, "qqc");
				expect(chat.mock.calls.map(([req]) => req.accountId)).toEqual([accountId, accountId, accountId, accountId]);
				expect(chat.mock.calls.map(([req]) => req.conversationId)).toEqual([
					conversationId,
					conversationId,
					conversationId,
					conversationId,
				]);
				expect(chat.mock.calls.map(([req]) => req.title)).toEqual(["研发群", "研发群", "研发群", "研发群"]);
				expect(reply.mock.calls.map((call: any[]) => [call[0].groupOpenid, call[1]]).sort()).toEqual(
					[
						["g1", "answer:0:0"],
						["g1", "answer:0:1"],
						["g1", "answer:1:0"],
						["g1", "answer:1:1"],
					].sort(),
				);
				// 网页端在这条共享的群会话里发起、且没有 runId 的轮次：两个成员都有可能，
				// 路由只能 fail-closed —— 谁都不回，绝不猜一个收件人。
				const replied = reply.mock.calls.length;
				const webIdentity = {
					conversationId,
					clientId: `plugin:qq:${accountId}`,
					...(withSessionId ? { sessionId: "session:group:g1" } : {}),
				};
				await bridge.handleRunEvent({ ...webIdentity, type: "run_start" });
				expect(bridge.pendingRuns.size).toBe(0);
				await bridge.handleRunEvent({
					...webIdentity,
					type: "message",
					message: { role: "assistant", content: "web:ambiguous" },
				});
				await bridge.handleRunEvent({ ...webIdentity, type: "run_end" });
				expect(reply.mock.calls.length).toBe(replied);
				expect(bridge.getRecentChats()).toHaveLength(2);
				expect(bridge.pendingRuns.size).toBe(0);
			} finally {
				await bridge.stop();
			}
		},
	);

	it("reset revokes a web round without runId without aborting a reused c1", async () => {
		const identity = { conversationId: "c1", clientId: "plugin:qq:reset", sessionId: "reset-session" };
		const abortRun = vi.fn(async () => ({ ok: true }));
		const bridge = new QqBotBridge({
			host: { chat: vi.fn(async () => ({ ...identity, runId: "initial" })), abortRun },
			getConfig: () => ({ allowAllSenders: true }),
		});
		const reply = vi.fn(async () => {});
		bridge.replyMessage = reply;
		try {
			await bridge.driveAuthor("u", "hello", { userOpenid: "u" });
			await bridge.handleRunEvent({ ...identity, runId: "initial", type: "run_end" });
			reply.mockClear();
			const web = { ...identity, clientId: "browser" };
			await bridge.handleRunEvent({ ...web, type: "run_start" });
			expect(bridge.pendingRuns.size).toBe(1);
			await bridge.handleRunEvent({ ...web, type: "message", message: { role: "assistant", content: "stale" } });
			expect(bridge.convSessionFor("dm:u", {})).toBe("reset-session");
			expect(await bridge.resetAuthorSession("u", { userOpenid: "u" }, {})).toBe(true);
			expect(abortRun).not.toHaveBeenCalled();
			// 按会话单元拆分：reset 只忘掉「这个单元」的会话文件，不自增 peer 的 epoch。
			expect(bridge.peerSessionSeq.has("u")).toBe(false);
			expect(bridge.convSessionFor("dm:u", {})).toBe("");
			await bridge.handleRunEvent({ ...web, type: "run_end" });
			await bridge.handleRunEvent({ ...web, type: "run_start" });
			expect(bridge.pendingRuns.size).toBe(0);
			expect(reply).not.toHaveBeenCalled();
		} finally {
			await bridge.stop();
		}
	});
	it("sessionId survives browser ownership changes; unknown run IDs and duplicate ends cannot deliver", async () => {
		const storage = { set: vi.fn(async () => {}) };
		const cfg = { appId: "account-a" };
		const bridge = new QqBotBridge({
			host: {
				storage,
				chat: vi.fn(async () => ({ conversationId: "c1", clientId: "plugin:qq:x", sessionId: "s1", runId: "r1" })),
			},
			getConfig: () => cfg,
		});
		bridge.replyMessage = vi.fn(async () => {});
		await bridge.driveAuthor("u", "hello", { groupOpenid: "group-a" });
		await bridge.handleRunEvent({ type: "run_end", conversationId: "c1", runId: "r1" });
		vi.mocked(bridge.replyMessage).mockClear();
		const identity = { conversationId: "renamed", clientId: "browser", sessionId: "s1" };
		await bridge.handleRunEvent({ ...identity, type: "run_start", runId: "unknown" });
		await bridge.handleRunEvent({
			...identity,
			type: "message",
			runId: "unknown",
			message: { role: "assistant", content: "wrong" },
		});
		await bridge.handleRunEvent({ ...identity, type: "run_end", runId: "unknown" });
		expect(bridge.replyMessage).not.toHaveBeenCalled();
		await bridge.handleRunEvent({ ...identity, type: "run_start" });
		await bridge.handleRunEvent({
			...identity,
			type: "message",
			message: { role: "assistant", content: "tool preface" },
		});
		await bridge.handleRunEvent({
			...identity,
			type: "message",
			message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] },
		});
		await bridge.handleRunEvent({
			...identity,
			type: "message",
			message: { role: "assistant", content: "final answer" },
		});
		await bridge.handleRunEvent({ ...identity, type: "run_end" });
		await bridge.handleRunEvent({ ...identity, type: "run_end" });
		expect(bridge.replyMessage).toHaveBeenCalledTimes(1);
		expect(vi.mocked(bridge.replyMessage).mock.calls[0][1]).toBe("final answer");
		await bridge.routeSave;
		expect(storage.set).toHaveBeenCalledWith(
			"sessionRoutes",
			expect.objectContaining({
				routes: expect.arrayContaining([["session:s1", expect.objectContaining({ authorId: "u" })]]),
			}),
		);
		await bridge.resetAuthorSession("u", {}, cfg);
		await bridge.handleRunEvent({ ...identity, type: "run_start" });
		expect(bridge.pendingRuns.size).toBe(0);
		await bridge.stop();
	});

	it("routes fail closed across accounts, group scopes, and ambiguous owners", () => {
		const cfg = { appId: "a", useSandbox: false };
		const bridge = new QqBotBridge({ host: {}, getConfig: () => cfg });
		const a = bridge.sessionPeer("u", { groupOpenid: "a" });
		const b = bridge.sessionPeer("u", { groupOpenid: "b" });
		const route = bridge.bindSessionRoute({ sessionId: "shared" }, a, { groupOpenid: "a" });
		expect(a).not.toBe(b);
		expect(bridge.bindSessionRoute({ sessionId: "shared" }, b, { groupOpenid: "b" })).toBeNull();
		expect(bridge.validSessionRoute(bridge.sessionRoutes.get("session:shared"))).toBe(false);
		cfg.appId = "b";
		expect(bridge.validSessionRoute(route)).toBe(false);
	});
	it("回执前事件按稳定 runId 重放，跨群不串话并用会话文件续聊", async () => {
		let bridge: any;
		const chat = vi.fn(async (_req: any) => {
			const n = chat.mock.calls.length;
			await bridge.handleRunEvent({
				type: "message",
				conversationId: `real-${n}`,
				runId: `r-${n}`,
				message: { role: "assistant", content: `answer-${n}` },
			});
			await bridge.handleRunEvent({ type: "run_end", conversationId: `real-${n}`, runId: `r-${n}` });
			return { conversationId: `real-${n}`, runId: `r-${n}`, sessionId: "group-session" };
		});
		bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.replyMessage = vi.fn(async () => {});
		for (const group of ["a", "b", "a"]) {
			await bridge.onInboundMessage(
				{ id: String(chat.mock.calls.length), group_openid: group, author: { id: "same" }, content: "hello" },
				"GROUP_AT_MESSAGE_CREATE",
			);
		}
		// 按会话单元拆分：跨群互不串话（a→b 各一个单元），同群（a→a）靠会话文件续聊。
		expect(chat.mock.calls.map(([req]) => req.accountId)).toEqual([
			peerAccountId("group:a"),
			peerAccountId("group:b"),
			peerAccountId("group:a"),
		]);
		expect(chat.mock.calls.map(([req]) => req.title)).toEqual(["QQ 群 a", "QQ 群 b", "QQ 群 a"]);
		expect(chat.mock.calls[0][0].sessionId).toBeUndefined();
		// 换了一个群就是另一个会话单元：不继承别处的会话文件。
		expect(chat.mock.calls[1][0].sessionId).toBeUndefined();
		expect(chat.mock.calls[2][0].sessionId).toBe("group-session");
		expect(chat.mock.calls[1][0].conversationId).not.toBe(chat.mock.calls[0][0].conversationId);
		expect(chat.mock.calls[2][0].conversationId).toBe(chat.mock.calls[0][0].conversationId);
		expect(bridge.replyMessage.mock.calls.map(([target, text]: any[]) => [target.groupOpenid, text])).toEqual([
			["a", "answer-1"],
			["b", "answer-2"],
			["a", "answer-3"],
		]);
		expect(bridge.pendingRuns.size).toBe(0);
		expect(bridge.runIdIndex.size).toBe(0);
		await bridge.stop();
	});

	it.each(["/new", "/clear", "/cwd default"])(
		"%s 只忘掉本单元的会话文件：账号与标题不变，下一条是新会话",
		async (command) => {
			let n = 0;
			const chat = vi.fn(async (req: any) => ({
				conversationId: req.conversationId,
				runId: `run-${++n}`,
				sessionId: `qq-session-${n}`,
			}));
			const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
			bridge.replyMessage = vi.fn(async () => {});
			const replyTarget = { userOpenid: "u" };
			try {
				await bridge.driveAuthor("u", "first", replyTarget);
				await bridge.handleRunEvent({ type: "run_end", runId: "run-1" });
				expect(bridge.convSessionFor("dm:u", {})).toBe("qq-session-1");
				await bridge.handleSlashCommand(command, { authorId: "u", replyTarget, cfg: {} });
				// `resetAuthorSession` 只清会话文件：下一条消息会新建一条会话（新 sessionId）。
				expect(bridge.convSessionFor("dm:u", {})).toBe("");
				await bridge.driveAuthor("u", "second", replyTarget);
				expect(chat.mock.calls[1][0].accountId).toBe(peerAccountId("dm:u"));
				expect(chat.mock.calls[1][0].accountId).toBe(chat.mock.calls[0][0].accountId);
				expect(chat.mock.calls[1][0].conversationId).toBe(chat.mock.calls[0][0].conversationId);
				expect(chat.mock.calls[1][0].title).toBe("QQ 私聊 u");
				expect(chat.mock.calls[1][0].title).toBe(chat.mock.calls[0][0].title);
				// 不续旧会话文件：宿主会新建一条，但标题仍然是原来那个。
				expect(chat.mock.calls[1][0].sessionId).toBeUndefined();
				expect(bridge.peerSessionSeq.has("u")).toBe(false);
			} finally {
				await bridge.stop();
			}
		},
	);

	it("两个单聊 peer 各自一个会话单元：accountId / conversationId / title 都不同", async () => {
		let n = 0;
		const chat = vi.fn(async (_req: any) => ({
			conversationId: `real-${++n}`,
			sessionId: `session-${n}`,
			runId: `run-${n}`,
		}));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.groupTitle = vi.fn(async () => "研发群");
		bridge.speakerLabels.set("g1:a", { label: "小明", at: Date.now() });
		bridge.replyMessage = vi.fn(async () => {});
		try {
			await bridge.onInboundMessage(
				{ id: "m-a", author: { id: "a", user_openid: "a" }, content: "hi a" },
				"C2C_MESSAGE_CREATE",
			);
			await bridge.onInboundMessage(
				{ id: "m-b", author: { id: "b", user_openid: "b" }, content: "hi b" },
				"C2C_MESSAGE_CREATE",
			);
			await bridge.onInboundMessage(
				{ id: "m-g", group_openid: "g1", author: { id: "a", member_openid: "a" }, content: "hi group" },
				"GROUP_AT_MESSAGE_CREATE",
			);
			const requests = chat.mock.calls.map(([req]) => req);
			expect(requests).toHaveLength(3);
			expect(requests[0].accountId).toBe(peerAccountId("dm:a"));
			expect(requests[1].accountId).toBe(peerAccountId("dm:b"));
			expect(requests[2].accountId).toBe(peerAccountId("group:g1"));
			expect(new Set(requests.map((req) => req.accountId)).size).toBe(3);
			expect(requests[0].conversationId).toBe(peerAccountId("dm:a", 0, "qqc"));
			expect(requests[1].conversationId).toBe(peerAccountId("dm:b", 0, "qqc"));
			expect(requests[2].conversationId).toBe(peerAccountId("group:g1", 0, "qqc"));
			expect(new Set(requests.map((req) => req.conversationId)).size).toBe(3);
			expect(requests.map((req) => req.title)).toEqual(["QQ 私聊 a", "QQ 私聊 b", "研发群"]);
			expect(requests.map((req) => req.text)).toEqual(["hi a", "hi b", "【小明】hi group"]);
			expect(requests.every((req) => req.sessionId === undefined)).toBe(true);
			expect(bridge.convSessionFor("dm:a", {})).toBe("session-1");
			expect(bridge.convSessionFor("dm:b", {})).toBe("session-2");
			expect(bridge.convSessionFor("group:g1", {})).toBe("session-3");
		} finally {
			await bridge.stop();
		}
	});

	it("同一个群里两个成员共用一个单元：账号 / 会话 / 标题相同，第二轮续开第一轮的 sessionId", async () => {
		let n = 0;
		const chat = vi.fn(async (_req: any) => ({
			conversationId: `real-${++n}`,
			sessionId: "group-session",
			runId: `run-${n}`,
		}));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.groupTitle = vi.fn(async () => "研发群");
		bridge.speakerLabels.set("g1:a", { label: "阿甲", at: Date.now() });
		bridge.speakerLabels.set("g1:b", { label: "阿乙", at: Date.now() });
		bridge.replyMessage = vi.fn(async () => {});
		try {
			await bridge.onInboundMessage(
				{ id: "g-1", group_openid: "g1", author: { id: "a", member_openid: "a" }, content: "甲说" },
				"GROUP_AT_MESSAGE_CREATE",
			);
			await bridge.onInboundMessage(
				{ id: "g-2", group_openid: "g1", author: { id: "b", member_openid: "b" }, content: "乙说" },
				"GROUP_AT_MESSAGE_CREATE",
			);
			const [first, second] = chat.mock.calls.map(([req]) => req);
			expect(first.accountId).toBe(peerAccountId("group:g1"));
			expect(second.accountId).toBe(first.accountId);
			expect(second.conversationId).toBe(first.conversationId);
			expect(first.title).toBe("研发群");
			expect(second.title).toBe("研发群");
			expect(first.text).toBe("【阿甲】甲说");
			expect(second.text).toBe("【阿乙】乙说");
			expect(first.sessionId).toBeUndefined();
			// 第二轮（另一个成员）续开第一轮的会话文件。
			expect(second.sessionId).toBe("group-session");
		} finally {
			await bridge.stop();
		}
	});

	it("群里 /new 后下一条是新会话（不带旧 sessionId），但标题仍是同一个", async () => {
		let n = 0;
		const chat = vi.fn(async (req: any) => ({
			conversationId: `real-${++n}`,
			runId: `run-${n}`,
			sessionId: req.sessionId || `group-session-${n}`,
		}));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.groupTitle = vi.fn(async () => "研发群");
		bridge.speakerLabels.set("g1:a", { label: "阿甲", at: Date.now() });
		bridge.replyMessage = vi.fn(async () => {});
		const inbound = (id: string, content: string) =>
			bridge.onInboundMessage(
				{ id, group_openid: "g1", author: { id: "a", member_openid: "a" }, content },
				"GROUP_AT_MESSAGE_CREATE",
			);
		try {
			await inbound("g-1", "第一句");
			await bridge.handleRunEvent({ type: "run_end", runId: "run-1" });
			expect(bridge.convSessionFor("group:g1", {})).toBe("group-session-1");
			await inbound("g-2", "/new");
			expect(bridge.convSessionFor("group:g1", {})).toBe("");
			await inbound("g-3", "第二句");
			const [first, second] = chat.mock.calls.map(([req]) => req);
			expect(first.sessionId).toBeUndefined();
			// 新会话：请求不再携带旧 sessionId。
			expect(second.sessionId).toBeUndefined();
			expect(second.accountId).toBe(first.accountId);
			expect(second.conversationId).toBe(first.conversationId);
			expect(first.title).toBe("研发群");
			expect(second.title).toBe("研发群");
			expect(bridge.convSessionFor("group:g1", {})).toBe("group-session-2");
		} finally {
			await bridge.stop();
		}
	});

	it("群消息正文带「【昵称】」前缀，让模型知道谁在说话", async () => {
		const chat = vi.fn(async (_req: any) => ({ conversationId: "real", runId: "run-1" }));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.groupTitle = vi.fn(async () => "研发群");
		bridge.groupSpeakerLabel = vi.fn(async () => "阿甲");
		bridge.replyMessage = vi.fn(async () => {});
		try {
			await bridge.onInboundMessage(
				{ id: "g-1", group_openid: "g1", author: { id: "a", member_openid: "a" }, content: "看下这个" },
				"GROUP_AT_MESSAGE_CREATE",
			);
			expect(vi.mocked(bridge.groupSpeakerLabel)).toHaveBeenCalledTimes(1);
			expect(chat.mock.calls[0][0].text).toBe("【阿甲】看下这个");
			// 单聊不加前缀：那里对话对象的身份就是会话单元本身。
			await bridge.onInboundMessage(
				{ id: "d-1", author: { id: "b", user_openid: "b" }, content: "单聊" },
				"C2C_MESSAGE_CREATE",
			);
			expect(chat.mock.calls[1][0].text).toBe("单聊");
		} finally {
			await bridge.stop();
		}
	});

	it("/new、/clear、/cwd default、/model default、/thinking default 之后都会新开会话（sessionId 不续）", async () => {
		let n = 0;
		const chat = vi.fn(async (_req: any) => ({
			conversationId: `real-${++n}`,
			sessionId: `qq-session-${n}`,
			runId: `run-${n}`,
		}));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.replyMessage = vi.fn(async () => {});
		const replyTarget = { userOpenid: "u" };
		try {
			await bridge.driveAuthor("u", "first", replyTarget);
			const first = chat.mock.calls[0][0];
			expect(first.accountId).toBe(peerAccountId("dm:u"));
			expect(first.title).toBe("QQ 私聊 u");
			expect(first.sessionId).toBeUndefined();
			await bridge.handleRunEvent({ type: "run_end", runId: "run-1" });
			expect(bridge.convSessionFor("dm:u", {})).toBe("qq-session-1");
			for (const command of ["/new", "/clear", "/cwd default", "/model default", "/thinking default"]) {
				await bridge.handleSlashCommand(command, { authorId: "u", replyTarget, cfg: {} });
			}
			expect(bridge.convSessionFor("dm:u", {})).toBe("");
			await bridge.driveAuthor("u", "second", replyTarget);
			const second = chat.mock.calls[1][0];
			expect(second.accountId).toBe(first.accountId);
			expect(second.conversationId).toBe(first.conversationId);
			expect(second.title).toBe(first.title);
			expect(second.text).toBe("second");
			// 会话文件被忘掉了：第二次请求不带 sessionId，宿主会新建一条。
			expect(second.sessionId).toBeUndefined();
			expect(bridge.peerSessionSeq.has("u")).toBe(false);
			expect(bridge.convSessionFor("dm:u", {})).toBe("qq-session-2");
		} finally {
			await bridge.stop();
		}
	});

	it("重启后把 peerSessions 回填到新 bridge，同一单元仍续开同一 sessionId", async () => {
		const store = new Map<string, unknown>();
		const storage = {
			get: vi.fn(async (key: string) => store.get(key)),
			set: vi.fn(async (key: string, value: unknown) => void store.set(key, value)),
		};
		let n = 0;
		const chat = vi.fn(async (_req: any) => ({
			conversationId: `real-${++n}`,
			sessionId: `qq-session-${n}`,
			runId: `run-${n}`,
		}));
		const first = new QqBotBridge({ host: { storage, chat }, getConfig: () => ({ allowAllSenders: true }) });
		first.replyMessage = vi.fn(async () => {});
		const replyTarget = { userOpenid: "a" };
		try {
			await first.driveAuthor("a", "before restart", replyTarget);
			expect(chat.mock.calls[0][0].sessionId).toBeUndefined();
			// 真实落盘：会话文件按「会话单元」存（dm:a），成员 openid 只记自己的运行态。
			await first.savePeers();
			const saved = store.get("peers") as { peers: Record<string, { sessionId: string }> };
			expect(Object.keys(saved.peers).sort()).toEqual(["a", "dm:a"]);
			expect(saved.peers["dm:a"].sessionId).toBe("qq-session-1");
			expect(saved.peers["a"].sessionId).toBe("");
			await first.handleRunEvent({ type: "run_end", runId: "run-1" });
		} finally {
			await first.stop();
		}
		// 重启：同一个 storage 新建 bridge，像 activate 那样回填 peerSessions。
		const second = new QqBotBridge({ host: { storage, chat }, getConfig: () => ({ allowAllSenders: true }) });
		second.replyMessage = vi.fn(async () => {});
		try {
			await second.loadPeers();
			expect(second.convSessionFor("dm:a", {})).toBe("qq-session-1");
			await second.driveAuthor("a", "after restart", replyTarget);
			expect(chat.mock.calls[1][0].text).toBe("after restart");
			expect(chat.mock.calls[1][0].sessionId).toBe("qq-session-1");
			expect(chat.mock.calls[1][0].accountId).toBe(chat.mock.calls[0][0].accountId);
			expect(chat.mock.calls[1][0].conversationId).toBe(chat.mock.calls[0][0].conversationId);
			expect(chat.mock.calls[1][0].title).toBe(chat.mock.calls[0][0].title);
		} finally {
			await second.stop();
		}
	});

	it.each(
		[false, true].flatMap((bindActive) =>
			[
				"/reset",
				"／ｒｅｓｅｔ",
				"/model default",
				"/model test-model",
				"/4 default",
				"4 test-model",
				"／４ test-model",
				"/thinking default",
				"/thinking high",
				"/5 default",
				"5 high",
				"／５ high",
				"/new",
				"/clear",
				"/2",
				"2",
				"2/new",
				"/2/new",
				"／ｎｅｗ",
				"／ｃｌｅａｒ",
				"／２",
				"２／ｎｅｗ",
				"/new 新提示Ａ",
				"2 新提示Ａ",
				"／２ 新提示Ａ",
				"/cwd default",
				"/workspace reset",
				`/cwd ${process.cwd()}`,
				`/workspace ${process.cwd()}`,
				`／１ ${process.cwd()}`,
			].map((command) => ({ bindActive, command })),
		),
	)("$command 之后是这条单元的新会话，账号与标题不变 (bindActive=$bindActive)", async ({ bindActive, command }) => {
		const sessions = new Map<string, { sessionId: string; texts: string[] }>();
		const chat = vi.fn(async (req: any) => {
			// 只有带 sessionId 才续开旧会话；否则宿主新建一条（新 conversationId + 新 sessionId）。
			const resumed = req.sessionId
				? [...sessions.entries()].find(([, session]) => session.sessionId === req.sessionId)?.[0]
				: undefined;
			const id = resumed || `canonical-${sessions.size}`;
			if (!sessions.has(id)) sessions.set(id, { sessionId: `session-${id}`, texts: [] });
			const session = sessions.get(id)!;
			session.texts.push(req.text);
			return { conversationId: id, clientId: `plugin:qq:${req.accountId}`, sessionId: session.sessionId };
		});
		const cfg = { bindActive, workspace: process.cwd(), allowAllSenders: true };
		const bridge = new QqBotBridge({
			host: { chat, getActiveConversation: () => ({ conversationId: "canonical-0" }) },
			getConfig: () => cfg,
		});
		bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
		let msg = 0;
		const inbound = (content: string) =>
			bridge.onInboundMessage(
				{
					id: `reset-${++msg}`,
					author: { id: "u", user_openid: "u" },
					content,
				},
				"C2C_MESSAGE_CREATE",
			);
		const finish = () => {
			const [id, session] = [...sessions.entries()].at(-1)!;
			return bridge.handleRunEvent({
				type: "run_end",
				conversationId: id,
				clientId: `plugin:qq:${peerAccountId("dm:u")}`,
				sessionId: session.sessionId,
			});
		};
		try {
			await inbound("旧上下文");
			await finish();
			const oldKey = [...bridge.conversationBindings.keys()][0];
			expect(oldKey).toMatch(/^peer:.*:0$/);
			expect(bridge.conversationBindings.get(oldKey).replyTarget).toMatchObject({ msgId: "reset-1" });
			const firstRequest = chat.mock.calls[0][0];
			expect(bridge.convSessionFor("dm:u", cfg)).toBe("session-canonical-0");
			bridge.webRunTexts.set(oldKey, "旧网页输出");
			bridge.conversationBindings.set("other", { authorId: "other", replyTarget: {} });
			bridge.userModels.set("u", "old-model");
			bridge.userThinkingLevels.set("u", "low");
			await inbound(command);
			if (command.includes("新提示Ａ")) {
				// `/new <提示词>` 扔掉旧会话后立刻在新会话上派发新回合，绑定指向最新一条消息。
				expect(bridge.conversationBindings.get(oldKey)?.replyTarget).toMatchObject({ msgId: "reset-2" });
			} else {
				expect(bridge.conversationBindings.has(oldKey)).toBe(false);
			}
			expect(bridge.webRunTexts.has(oldKey)).toBe(false);
			expect(bridge.conversationBindings.has("other")).toBe(true);
			if (command.includes("新提示Ａ")) {
				expect(chat.mock.calls.at(-1)![0].text).toBe("新提示Ａ");
				await finish();
			} else {
				await inbound("新上下文");
				await finish();
			}
			// 按会话单元拆分：命令之后是**新的一条会话**（旧会话文件不再续开），但单元身份（账号 / 标题）不变。
			expect([...sessions.keys()]).toEqual(["canonical-0", "canonical-1"]);
			expect(sessions.get("canonical-0")!.texts).toEqual(["旧上下文"]);
			expect(sessions.get("canonical-1")!.texts).toEqual([command.includes("新提示Ａ") ? "新提示Ａ" : "新上下文"]);
			const last = chat.mock.calls.at(-1)![0];
			expect(last.accountId).toBe(peerAccountId("dm:u"));
			expect(last.accountId).toBe(firstRequest.accountId);
			expect(last.conversationId).toBe(firstRequest.conversationId);
			expect(last.title).toBe("QQ 私聊 u");
			expect(last.title).toBe(firstRequest.title);
			expect(last.sessionId).toBeUndefined();
			expect(bridge.peerSessionSeq.has("u")).toBe(false);
			expect(last.cwd).toBe(process.cwd());
			if (/model|\/4|^4|４/.test(command)) {
				expect(last.model).toBe(command.includes("default") ? undefined : "test-model");
			}
			if (/thinking|\/5|^5|５/.test(command)) {
				expect(last.thinkingLevel).toBe(command.includes("default") ? undefined : "high");
			}
			await inbound("继续");
			const resumed = chat.mock.calls.at(-1)![0];
			expect(resumed.sessionId).toBe("session-canonical-1");
			expect(resumed.accountId).toBe(firstRequest.accountId);
			expect(resumed.conversationId).toBe(firstRequest.conversationId);
			expect(sessions.get("canonical-1")!.texts).toEqual([
				command.includes("新提示Ａ") ? "新提示Ａ" : "新上下文",
				"继续",
			]);
		} finally {
			await bridge.stop();
		}
	});

	it.each([
		"/new",
		"/clear",
		"/reset",
		"/cwd default",
		`/workspace ${process.cwd()}`,
		"/model default",
		"/4 test-model",
		"/thinking default",
		"/5 high",
	])("%s preserves workspace and bindings when abort fails", async (command) => {
		const bridge = new QqBotBridge({
			host: { abortRun: vi.fn().mockResolvedValue({ ok: false }) },
			getConfig: () => ({ allowAllSenders: true }),
		});
		bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
		bridge.userWorkspaces.set("u", "old-workspace");
		bridge.userActiveConvs.set("u", "old");
		bridge.conversationBindings.set("old", { authorId: "u", replyTarget: {} });
		bridge.pendingRuns.set("old", { authorId: "u", runId: "running" });
		await bridge.handleSlashCommand(command, { authorId: "u", replyTarget: {}, cfg: {} });
		expect(bridge.userWorkspaces.get("u")).toBe("old-workspace");
		expect(bridge.peerSessionSeq.has("u")).toBe(false);
		expect(bridge.userActiveConvs.get("u")).toBe("old");
		expect(bridge.conversationBindings.has("old")).toBe(true);
		expect(bridge.pendingRuns.has("old")).toBe(true);
	});

	it("status reports the peer's actual delivery mode after reset", async () => {
		const cfg = { bindActive: true };
		const bridge = new QqBotBridge({ host: {}, getConfig: () => cfg });
		bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
		const command = (text: string, authorId = "u") =>
			bridge.handleSlashCommand(text, { authorId, replyTarget: {}, cfg });
		await command("/status");
		expect(vi.mocked(bridge.replyMessage).mock.calls.at(-1)![1]).toContain("投递到网页活跃会话");
		// 投递模式只看 epoch：按会话单元拆分后 /reset 也不会自增 epoch。
		await command("/reset");
		expect(bridge.peerSessionSeq.has("u")).toBe(false);
		await command("/status");
		expect(vi.mocked(bridge.replyMessage).mock.calls.at(-1)![1]).toContain("投递到网页活跃会话");
		await command("/status", "other");
		expect(vi.mocked(bridge.replyMessage).mock.calls.at(-1)![1]).toContain("投递到网页活跃会话");
		// 只有真正的旧 epoch（历史留下的独立会话）才显示“独立无头会话”。
		bridge.peerSessionSeq.set("u", 1);
		await command("/status");
		expect(vi.mocked(bridge.replyMessage).mock.calls.at(-1)![1]).toContain("独立无头会话");
	});

	it.each(["reset", "stop", "abort"].flatMap((action) => [false, true].map((reject) => ({ action, reject }))))(
		"late chat receipt cannot resurrect state after $action (reject=$reject)",
		async ({ action, reject }) => {
			let receipt!: (value: any) => void;
			let failReceipt!: (reason: Error) => void;
			const chat = vi
				.fn()
				.mockImplementationOnce(
					() =>
						new Promise((resolve, rejectReceipt) => {
							receipt = resolve;
							failReceipt = rejectReceipt;
						}),
				)
				.mockResolvedValue({ conversationId: "new-context", runId: "new-run" });
			const cfg = { bindActive: true };
			const bridge = new QqBotBridge({
				host: {
					chat,
					abortRun: vi.fn().mockResolvedValue({ ok: true }),
					getActiveConversation: () => ({ conversationId: "web-old" }),
				},
				getConfig: () => cfg,
			});
			bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
			try {
				const dispatch = bridge.driveAuthor("u", "old", {});
				await bridge.handleRunEvent({
					type: "message",
					conversationId: "old-canonical",
					runId: "old-run",
					message: { role: "assistant", content: "stale" },
				});
				if (action === "stop") await bridge.stop();
				else
					await bridge.handleSlashCommand(action === "reset" ? "/reset" : "/stop", {
						authorId: "u",
						replyTarget: {},
						cfg,
					});
				if (action === "reset") await bridge.driveAuthor("u", "fresh", {});
				if (reject) failReceipt(new Error("late failure"));
				else receipt({ conversationId: "old-canonical", runId: "old-run" });
				await dispatch;
				expect(bridge.userActiveConvs.get("u")).toBe(action === "reset" ? "new-context" : undefined);
				expect(bridge.conversationBindings.has("old-canonical")).toBe(false);
				expect(bridge.runIdIndex.has("old-run")).toBe(false);
				expect(bridge.inFlightConvs.size).toBe(0);
				expect(bridge.earlyRunEvents.size).toBe(0);
				expect(bridge.pendingRuns.size).toBe(action === "reset" ? 1 : 0);
				expect(vi.mocked(bridge.replyMessage).mock.calls.some((call: any[]) => String(call[1]).includes("stale"))).toBe(
					false,
				);
				if (action === "stop") {
					expect(bridge.conversationBindings.size).toBe(0);
					expect(bridge.status.state).toBe("idle");
				}
			} finally {
				await bridge.stop();
			}
		},
	);

	it.each(
		[false, true].flatMap((webSync) =>
			["/reset", "/4 test-model", "/5 high", "stop", "continue", ...(webSync ? ["rebind"] : [])].map((action) => ({
				webSync,
				action,
			})),
		),
	)("chunk delivery webSync=$webSync reacts to $action during first send", async ({ webSync, action }) => {
		const cfg = { bindActive: true };
		const bridge = new QqBotBridge({ host: {}, getConfig: () => cfg });
		let release!: () => void;
		let started!: () => void;
		const sending = new Promise<void>((resolve) => {
			started = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const target = { msgId: "old-target" };
		const text = "旧输出段落\n".repeat(1500);
		const reply = vi.fn(async (replyTarget: any) => {
			if (replyTarget === target && reply.mock.calls.filter(([t]) => t === target).length === 1) {
				started();
				await blocked;
			}
		});
		bridge.replyMessage = reply;
		const identity = { conversationId: "old", clientId: "plugin:qq:chunks", sessionId: "chunk-session" };
		const key = webSync ? "session:chunk-session" : "peer:u:0";
		bridge.conversationBindings.set(key, { authorId: "u", replyTarget: target });
		if (webSync) {
			bridge.bindSessionRoute(identity, "u", target);
			await bridge.handleRunEvent({ ...identity, type: "run_start" });
		} else bridge.pendingRuns.set(key, { ...identity, authorId: "u", replyTarget: target });
		await bridge.handleRunEvent({ ...identity, type: "message", message: { role: "assistant", content: text } });
		const delivery = bridge.handleRunEvent({ ...identity, type: "run_end" });
		try {
			await sending;
			if (action === "stop") await bridge.stop();
			else if (action === "rebind") bridge.bindSessionRoute(identity, "u", { msgId: "new-target" });
			else if (action !== "continue") await bridge.handleSlashCommand(action, { authorId: "u", replyTarget: {}, cfg });
			release();
			await delivery;
			const sent = reply.mock.calls.filter(([t]) => t === target);
			// 按会话单元拆分后 /reset、/model、/thinking 不再自增 epoch：无头 QQ 轮次（webSync=false）在 run_end
			// 进入投递前就从 pendingRuns 里 forget 了，命令层已经没有对象可撤，在途分块会继续发完。
			// （webSync=true 靠会话路由失效撤回，stop() 靠 stopGeneration 撤回，两者不受影响。）
			const unrevocable = !webSync && ["/reset", "/4 test-model", "/5 high"].includes(action);
			if (unrevocable) {
				expect(reply.mock.calls.some(([, txt]: any[]) => String(txt).includes("中止失败"))).toBe(false);
				expect(sent.length).toBe(chunkMarkdownText(text.trim(), 3000).length);
				expect(bridge.status.messagesReplied).toBe(1);
				expect(bridge.status.lastReplyAt).not.toBeNull();
			} else {
				expect(sent.length).toBe(action === "continue" ? chunkMarkdownText(text.trim(), 3000).length : 1);
				expect(bridge.status.messagesReplied).toBe(action === "continue" ? 1 : 0);
				expect(bridge.status.lastReplyAt === null).toBe(action !== "continue");
			}
		} finally {
			release();
			await delivery;
			await bridge.stop();
		}
	});

	it("/stop 在附件下载前执行", async () => {
		const bridge = new QqBotBridge({ host: {}, getConfig: () => ({ allowAllSenders: true }) });
		bridge.replyMessage = vi.fn(async () => {});
		const collect = vi.spyOn(bridge, "collectInboundMedia");
		await bridge.onInboundMessage(
			{ id: "stop-media", author: { id: "u" }, content: "/stop", attachments: [{ url: "https://cdn/slow.png" }] },
			"C2C_MESSAGE_CREATE",
		);
		expect(collect).not.toHaveBeenCalled();
		await bridge.stop();
	});

	it("同用户不同 thread 使用不同会话键", () => {
		const bridge = new QqBotBridge({ host: {}, getConfig: () => ({ allowAllSenders: true }) });
		expect(bridge.sessionPeer("u", { channelId: "c", threadId: "a" })).not.toBe(
			bridge.sessionPeer("u", { channelId: "c", threadId: "b" }),
		);
	});

	it("旧宿主回执没有 runId 时中止真实 conversationId", async () => {
		const abortRun = vi.fn(async (_id: string) => ({ ok: true }));
		const bridge = new QqBotBridge({
			host: { chat: vi.fn(async () => ({ conversationId: "legacy-real" })), abortRun },
			getConfig: () => ({ allowAllSenders: true }),
		});
		bridge.replyMessage = vi.fn(async () => {});
		await bridge.driveAuthor("u", "work", { userOpenid: "u" });
		await bridge.handleSlashCommand("/abort", { authorId: "u", replyTarget: {}, cfg: {} });
		expect(abortRun).toHaveBeenCalledExactlyOnceWith("legacy-real");
		await bridge.stop();
	});

	it("/abort、/stop、/8 优先中止稳定 runId，失败保留运行并诚实提示", async () => {
		const abortRun = vi.fn().mockResolvedValue({ ok: false, error: "拒绝" });
		const bridge = new QqBotBridge({
			host: { chat: vi.fn(async () => ({ conversationId: "real", runId: "pr-qq-stable" })), abortRun },
			getConfig: () => ({ allowAllSenders: true }),
		});
		bridge.replyMessage = vi.fn(async () => {});
		await bridge.driveAuthor("u", "work", { userOpenid: "u" });
		await bridge.handleSlashCommand("/abort", { authorId: "u", replyTarget: {}, cfg: {} });
		expect(abortRun).toHaveBeenCalledWith("pr-qq-stable");
		expect(bridge.pendingRuns.size).toBeGreaterThan(0);
		expect(bridge.replyMessage).toHaveBeenCalledWith({}, expect.stringContaining("中止失败"));
		abortRun.mockResolvedValue({ ok: true });
		await bridge.handleSlashCommand("/stop", { authorId: "u", replyTarget: {}, cfg: {} });
		expect(bridge.pendingRuns.size).toBe(0);
		expect(bridge.runIdIndex.size).toBe(0);
		await bridge.driveAuthor("u", "again", { userOpenid: "u" });
		await bridge.handleSlashCommand("/8", { authorId: "u", replyTarget: {}, cfg: {} });
		expect(abortRun.mock.calls.map(([id]) => id)).toEqual(["pr-qq-stable", "pr-qq-stable", "pr-qq-stable"]);
		await bridge.stop();
	});
});

describe("QQ 纯函数与辅助方法测试", () => {
	it("stripInternalMarkers 剥离内部标记与清理空行", () => {
		const raw = "这是回答[[plan:123]]中间内容[[conv:xyz]]结尾。\n\n\n新行";
		expect(stripInternalMarkers(raw)).toBe("这是回答中间内容结尾。\n\n新行");
	});

	it("peerAccountId 生成稳定的 qq_ 前缀脱敏 ID", () => {
		const id1 = peerAccountId("OPENID_123456");
		const id2 = peerAccountId("OPENID_123456");
		expect(id1).toBe(id2);
		expect(id1.startsWith("qq_")).toBe(true);
		expect(peerAccountId("")).toBe("qq_default");
	});

	it("extractQqText 剥离机器人 <@!botId> 与 <@botId> 标签", () => {
		const text1 = "<@!10203040> 帮我写一个快速排序算法";
		expect(extractQqText(text1, "10203040")).toBe("帮我写一个快速排序算法");

		const text2 = "<@10203040> 帮我写一个函数";
		expect(extractQqText(text2, "10203040")).toBe("帮我写一个函数");
	});
});

describe("QqBotBridge 双工逻辑测试", () => {
	it("白名单模式：不在白名单内的用户会被拒绝，不触发 host.chat", async () => {
		const chatSpy = vi.fn();
		const bridge = new QqBotBridge({
			host: { chat: chatSpy },
			getConfig: () => ({
				appId: "102030",
				clientSecret: "mock_secret",
				allowedUsers: ["ALLOWED_USER_1"],
			}),
		});

		await bridge.onInboundMessage(
			{
				id: "msg_qq_1",
				channel_id: "c_123",
				author: { id: "STRANGER_USER", bot: false },
				content: "你好",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(chatSpy).not.toHaveBeenCalled();
	});

	it("斜杠命令 /help 应当直接回复帮助说明，不触发 host.chat", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ id: "m_reply_1" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const chatSpy = vi.fn();
		const bridge = new QqBotBridge({
			host: { chat: chatSpy },
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.onInboundMessage(
			{
				id: "msg_qq_2",
				channel_id: "c_123",
				author: { id: "ALLOWED_USER_1", bot: false },
				content: "/help",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(chatSpy).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/c_123/messages"),
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining("QQ 机器人帮助"),
			}),
		);

		vi.unstubAllGlobals();
	});

	it("正常入站消息派发到 host.chat，并在 run_end 时回复 Markdown", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "mock_qq_token", id: "m_reply_2" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		let runHandler: ((ev: any) => void) | null = null;
		const chatSpy = vi
			.fn()
			.mockResolvedValue({ conversationId: "conv_qq_1", clientId: "plugin:qq:markdown", sessionId: "qq-markdown" });

		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.start();

		await bridge.onInboundMessage(
			{
				id: "msg_qq_3",
				channel_id: "c_123",
				author: { id: "ALLOWED_USER_1", bot: false },
				content: "帮我写一个函数",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(chatSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "帮我写一个函数",
				accountId: expect.stringMatching(/^qq_/),
			}),
		);

		const convId = "conv_qq_1";
		const identity = { clientId: "plugin:qq:markdown", sessionId: "qq-markdown" };

		runHandler!({
			...identity,
			conversationId: convId,
			type: "message",
			message: {
				role: "assistant",
				content: "```typescript\nfunction test() {}\n```[[plan:qq]]",
			},
		});

		await runHandler!({ ...identity, conversationId: convId, type: "run_end" });

		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/c_123/messages"),
			expect.objectContaining({
				body: expect.stringContaining("function test()"),
			}),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("长回复按 3000 字分块后，replyMessage 调用时的 msg_seq 严格从 1 递增", async () => {
		const replySpy = vi.fn().mockResolvedValue({});
		let runHandler: ((ev: any) => void) | null = null;
		const chatSpy = vi
			.fn()
			.mockResolvedValue({ conversationId: "conv_qq_long", clientId: "plugin:qq:long", sessionId: "qq-long" });

		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "mock_qq_token" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		bridge.replyMessage = replySpy;
		await bridge.start();

		await bridge.onInboundMessage(
			{
				id: "msg_qq_4",
				channel_id: "c_123",
				author: { id: "ALLOWED_USER_1", bot: false },
				content: "请生成长文本",
			},
			"AT_MESSAGE_CREATE",
		);

		const convId = "conv_qq_long";
		const identity = { clientId: "plugin:qq:long", sessionId: "qq-long" };

		const longReply = "A".repeat(3500);
		runHandler!({
			...identity,
			conversationId: convId,
			type: "message",
			message: {
				role: "assistant",
				content: longReply,
			},
		});

		await runHandler!({ ...identity, conversationId: convId, type: "run_end" });

		expect(replySpy).toHaveBeenCalledTimes(2);
		expect(replySpy.mock.calls[0][2]).toBe(1);
		expect(replySpy.mock.calls[1][2]).toBe(2);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("ensureAccessToken：未到期直接复用，到期惰性刷新", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "token_v2", expires_in: 7200 }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const bridge = new QqBotBridge({
			host: { chat: vi.fn() },
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		bridge.accessToken = "token_v1";
		bridge.tokenExpiresAt = Date.now() + 7200 * 1000;

		const t1 = await bridge.ensureAccessToken();
		expect(t1).toBe("token_v1");
		expect(fetchMock).not.toHaveBeenCalled();

		bridge.tokenExpiresAt = Date.now() + 60 * 1000;

		const t2 = await bridge.ensureAccessToken();
		expect(t2).toBe("token_v2");
		expect(bridge.accessToken).toBe("token_v2");
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("onClientMessage 请求-响应配对：回显 __rid 并正确分发 get_state 与 test_config", async () => {
		let clientHandler: ((msg: any, reply: (payload: any) => void) => Promise<void>) | null = null;
		const mockStorage = new Map<string, any>();
		const mockHost = {
			storage: {
				get: async (k: string) => mockStorage.get(k),
				set: async (k: string, v: any) => mockStorage.set(k, v),
			},
			secrets: {
				getAll: async () => ({}),
			},
			onClientMessage: (fn: any) => {
				clientHandler = fn;
			},
			registerTool: vi.fn(),
		};

		await activate(mockHost as any);
		expect(clientHandler).toBeDefined();

		let replyData: any = null;
		await clientHandler!({ type: "get_state", __rid: "qq-req-1" }, (res: any) => {
			replyData = res;
		});

		expect(replyData).toBeDefined();
		expect(replyData.__rid).toBe("qq-req-1");
		expect(replyData.type).toBe("state");

		let testReply: any = null;
		await clientHandler!(
			{
				type: "test_config",
				__rid: "qq-req-2",
				config: { appId: "1905849155", clientSecret: "" },
			},
			(res: any) => {
				testReply = res;
			},
		);

		expect(testReply).toBeDefined();
		expect(testReply.__rid).toBe("qq-req-2");
		expect(testReply.success).toBe(false);
		expect(testReply.message).toContain("未填入 AppID 或 ClientSecret");
	});

	it("工作台发媒体：本地文件自动上传（file_data）后以 msg_type=7 发出", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qq-send-"));
		try {
			writeFileSync(join(dir, "pic.png"), Buffer.from("PNGDATA"));
			const calls: any[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: any, init?: any) => {
					const u = String(url);
					const body = init?.body ? JSON.parse(String(init.body)) : null;
					calls.push({ url: u, body });
					if (u.includes("getAppAccessToken")) {
						return { ok: true, json: async () => ({ access_token: "tk", expires_in: 7200 }) } as Response;
					}
					if (u.endsWith("/files")) return { ok: true, json: async () => ({ file_info: "FI_LOCAL" }) } as Response;
					if (u.endsWith("/messages")) return { ok: true, json: async () => ({ id: "m_media" }) } as Response;
					return { ok: true, json: async () => ({}) } as Response;
				}),
			);

			let clientHandler: ((msg: any, reply: (payload: any) => void) => Promise<void>) | null = null;
			const mockHost = {
				storage: {
					get: async () => ({ appId: "102030", clientSecret: "sec", workspace: dir }),
					set: async () => {},
				},
				secrets: { getAll: async () => ({}) },
				onClientMessage: (fn: any) => {
					clientHandler = fn;
				},
				registerTool: vi.fn(),
			};
			await activate(mockHost as any);

			let replyData: any = null;
			await clientHandler!(
				{ type: "send_message", media: "pic.png", openid: "openid-u1", openidType: "user", text: "看图" },
				(res: any) => {
					replyData = res;
				},
			);

			expect(replyData?.success).toBe(true);
			const upload = calls.find((c) => c.url.endsWith("/files"));
			expect(upload.url).toContain("/v2/users/openid-u1/files");
			expect(upload.body.file_type).toBe(1);
			expect(upload.body.file_data).toBe(Buffer.from("PNGDATA").toString("base64"));
			const msg = calls.find((c) => c.url.endsWith("/messages"));
			expect(msg.body).toMatchObject({ msg_type: 7, media: { file_info: "FI_LOCAL" }, content: "看图" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
			vi.unstubAllGlobals();
		}
	});

	it("工作台发媒体：子频道只接受公网 URL（本地文件明确报错）", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qq-send-ch-"));
		try {
			writeFileSync(join(dir, "pic.png"), Buffer.from("PNGDATA"));
			let clientHandler: ((msg: any, reply: (payload: any) => void) => Promise<void>) | null = null;
			const mockHost = {
				storage: {
					get: async () => ({ appId: "102030", clientSecret: "sec", workspace: dir, defaultChannelId: "ch1" }),
					set: async () => {},
				},
				secrets: { getAll: async () => ({}) },
				onClientMessage: (fn: any) => {
					clientHandler = fn;
				},
				registerTool: vi.fn(),
			};
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response),
			);
			await activate(mockHost as any);

			let replyData: any = null;
			await clientHandler!({ type: "send_message", media: "pic.png", channelId: "ch1" }, (res: any) => {
				replyData = res;
			});
			expect(replyData?.success).toBe(false);
			expect(String(replyData?.message)).toContain("公网 http(s)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			vi.unstubAllGlobals();
		}
	});

	it("get_state 回传 inboundMedia 开关（默认开启）", async () => {
		let clientHandler: ((msg: any, reply: (payload: any) => void) => Promise<void>) | null = null;
		const mockHost = {
			storage: { get: async () => ({ appId: "1" }), set: async () => {} },
			secrets: { getAll: async () => ({}) },
			onClientMessage: (fn: any) => {
				clientHandler = fn;
			},
			registerTool: vi.fn(),
		};
		await activate(mockHost as any);
		let replyData: any = null;
		await clientHandler!({ type: "get_state" }, (res: any) => {
			replyData = res;
		});
		expect(replyData.config.inboundMedia).toBe(true);
	});

	it("checkCwdValid 能够正确拦截非法或不存在的路径", () => {
		expect(checkCwdValid("").ok).toBe(false);
		expect(checkCwdValid("Z:/non_existent_path_xyz_123").ok).toBe(false);
		expect(checkCwdValid(process.cwd()).ok).toBe(true);
	});

	it("QQ 斜杠命令支持 /4 model 与 /5 thinking 切换，并自增代次透传给 host.chat", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ id: "m_reply_cmd" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const chatSpy = vi.fn().mockResolvedValue({ conversationId: "conv_qq_m" });
		const bridge = new QqBotBridge({
			host: { chat: chatSpy },
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.onInboundMessage(
			{
				id: "msg_cmd_1",
				channel_id: "c_123",
				author: { id: "USER_A", bot: false },
				content: "/4 deepseek/deepseek-chat",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(bridge.userModels.get(bridge.sessionPeer("USER_A", { channelId: "c_123" }))).toBe("deepseek/deepseek-chat");

		await bridge.onInboundMessage(
			{
				id: "msg_cmd_2",
				channel_id: "c_123",
				author: { id: "USER_A", bot: false },
				content: "/5 high",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(bridge.userThinkingLevels.get(bridge.sessionPeer("USER_A", { channelId: "c_123" }))).toBe("high");

		await bridge.onInboundMessage(
			{
				id: "msg_cmd_3",
				channel_id: "c_123",
				author: { id: "USER_A", bot: false },
				content: "写一个二分查找",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(chatSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				model: "deepseek/deepseek-chat",
				thinkingLevel: "high",
				text: expect.stringContaining("写一个二分查找"),
			}),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("双向同步：电脑网页端在 QQ 关联会话中的回复，能自动同步推送回 QQ 目标", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ id: "m_reply_sync" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		let runHandler: ((ev: any) => void) | null = null;
		const identity = { conversationId: "conv_qq_sync", clientId: "plugin:qq:sync", sessionId: "qq-sync" };
		const chatSpy = vi.fn().mockResolvedValue(identity);

		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret", bindActive: true }),
		});

		await bridge.start();

		await bridge.onInboundMessage(
			{
				id: "msg_in_1",
				channel_id: "c_sync_1",
				author: { id: "USER_SYNC", bot: false },
				content: "同步测试提问",
			},
			"AT_MESSAGE_CREATE",
		);

		await runHandler!({ ...identity, type: "run_end" });

		const chats = bridge.getRecentChats();
		expect(chats.length).toBeGreaterThan(0);
		expect(chats[0].lastUserText).toBe("同步测试提问");

		const webIdentity = { ...identity, clientId: "browser:sync" };
		await runHandler!({ ...webIdentity, type: "run_start" });
		await runHandler!({
			...webIdentity,
			type: "message",
			message: {
				role: "assistant",
				content: "这是电脑网页端生成的回答内容",
			},
		});

		await runHandler!({ ...webIdentity, type: "run_end" });

		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/c_sync_1/messages"),
			expect.objectContaining({
				body: expect.stringContaining("这是电脑网页端生成的回答内容"),
			}),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("发送单斜杠 / 应当直接回复快捷指令菜单，不触发 host.chat", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ id: "m_reply_menu" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const chatSpy = vi.fn();
		const bridge = new QqBotBridge({
			host: { chat: chatSpy },
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.onInboundMessage(
			{
				id: "msg_slash_only",
				channel_id: "c_123",
				author: { id: "USER_SLASH", bot: false },
				content: "/",
			},
			"AT_MESSAGE_CREATE",
		);

		expect(chatSpy).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/c_123/messages"),
			expect.objectContaining({
				body: expect.stringContaining("QQ 机器人帮助与快捷指令菜单"),
			}),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("安全隔离守卫：电脑网页端自身发起的其他日常对话，绝不会被错误收录到 QQ 最近互动中", async () => {
		const chatSpy = vi.fn();
		let runHandler: ((ev: any) => void) | null = null;
		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.start();

		runHandler!({
			conversationId: "conv_unrelated_web_chat_1",
			type: "message",
			message: {
				role: "assistant",
				content: "这是用户在网页端自己写代码的对话内容，与 QQ 无关",
			},
		});

		await runHandler!({
			conversationId: "conv_unrelated_web_chat_1",
			type: "run_end",
		});

		const chats = bridge.getRecentChats();
		expect(chats.find((c) => c.conversationId === "conv_unrelated_web_chat_1")).toBeUndefined();
		expect(chats.length).toBe(0);

		await bridge.stop();
	});

	it("提问进入后若宿主分配了真实会话 ID（与初始临时 ID 不同），recentChats 应当迁移且仅有 1 条记录", async () => {
		let runHandler: ((ev: any) => void) | null = null;
		const chatSpy = vi.fn().mockResolvedValue({ conversationId: "c5" });
		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
				broadcast: vi.fn(),
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.start();

		await bridge.onInboundMessage(
			{
				id: "msg_in_single",
				channel_id: "c_news",
				author: { id: "E009F0BF1B068C38C46CF14EA50FCCA3", bot: false },
				content: "今日新闻",
			},
			"AT_MESSAGE_CREATE",
		);

		const chats = bridge.getRecentChats();
		expect(chats.length).toBe(1);
		expect(chats[0].conversationId).toBe("c5");
		expect(chats[0].lastUserText).toBe("今日新闻");
		expect([...bridge.userActiveConvs.values()]).toContain("c5");

		await runHandler!({
			conversationId: "c5",
			type: "run_end",
		});

		const tempId = `qq_${"E009F0BF1B068C38C46CF14EA50FCCA3".slice(-8)}_0`;
		expect(bridge.pendingRuns.has(tempId)).toBe(false);
		expect(bridge.pendingRuns.has("c5")).toBe(false);

		const chatsAfter = bridge.getRecentChats();
		expect(chatsAfter.length).toBe(1);
		expect(chatsAfter[0].conversationId).toBe("c5");

		await bridge.stop();
	});

	it("频道通知广播：AI 提问待确认 (ask_user_question) 自动格式化并推送到指定频道，支持防重复", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "mock_qq_token", id: "m_broadcast_1" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const bridge = new QqBotBridge({
			host: {
				broadcast: vi.fn(),
			},
			getConfig: () => ({
				allowAllSenders: true,
				appId: "102030",
				clientSecret: "mock_secret",
				defaultChannelId: "channel_broad_123",
				notifyOnQuestion: true,
			}),
		});

		bridge.accessToken = "mock_token";
		bridge.tokenExpiresAt = Date.now() + 3600 * 1000;
		bridge.running = true;

		const args = JSON.stringify({
			questions: [
				{
					id: "confirm_deploy",
					header: "部署确认",
					question: "是否确认将代码推送到生产环境？",
					options: [{ label: "确认继续", recommended: true }, { label: "取消操作" }],
				},
			],
		});

		await bridge.handleRunEvent({
			conversationId: "web_conv_888",
			type: "tool_start",
			toolName: "ask_user_question",
			toolCallId: "call_ask_1",
			argsText: args,
		});

		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/channel_broad_123/messages"),
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining("部署确认"),
			}),
		);

		fetchMock.mockClear();
		await bridge.handleRunEvent({
			conversationId: "web_conv_888",
			type: "tool_start",
			toolName: "ask_user_question",
			toolCallId: "call_ask_1",
			argsText: args,
		});
		expect(fetchMock).not.toHaveBeenCalled();

		await bridge.stop();
		vi.unstubAllGlobals();
	});

	it("频道通知广播：普通网页会话在 run_end 时根据 notifyOnRunEnd 推送完成摘要", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "mock_qq_token", id: "m_broadcast_2" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const bridge = new QqBotBridge({
			host: {
				broadcast: vi.fn(),
			},
			getConfig: () => ({
				allowAllSenders: true,
				appId: "102030",
				clientSecret: "mock_secret",
				broadcastChannelId: "channel_custom_999",
				notifyOnRunEnd: true,
			}),
		});

		bridge.accessToken = "mock_token";
		bridge.tokenExpiresAt = Date.now() + 3600 * 1000;
		bridge.running = true;

		await bridge.handleRunEvent({
			conversationId: "web_conv_999",
			type: "run_start",
			task: "修复登录接口 500 异常",
			at: Date.now() - 5000,
		});

		await bridge.handleRunEvent({
			conversationId: "web_conv_999",
			type: "message",
			message: {
				role: "assistant",
				content: "已查明空指针原因并已修复，全部 12 项单元测试通过。",
			},
		});

		await bridge.handleRunEvent({
			conversationId: "web_conv_999",
			type: "run_end",
			stopReason: "stop",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/channel_custom_999/messages"),
			expect.objectContaining({
				method: "POST",
				body: expect.stringContaining("已查明空指针原因并已修复"),
			}),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});
});

describe("QQ：对话被过户（改名 + 换客户端）后仍按 runId 回包", () => {
	it("conversationId 改名、clientId 变成浏览器后，run_end 仍回复到原频道", async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ access_token: "mock_qq_token", id: "m_reply_9" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		let runHandler: ((ev: any) => void) | null = null;
		const chatSpy = vi.fn().mockResolvedValue({ conversationId: "c1", clientId: "plugin:qq:x", runId: "pr-qq-9" });

		const bridge = new QqBotBridge({
			host: {
				chat: chatSpy,
				onRunEvent: (fn: any) => {
					runHandler = fn;
					return () => {};
				},
			},
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
		});

		await bridge.start();
		await bridge.onInboundMessage(
			{
				id: "msg_qq_takeover",
				channel_id: "c_123",
				author: { id: "ALLOWED_USER_1", bot: false },
				content: "查一下磁盘占用",
			},
			"AT_MESSAGE_CREATE",
		);

		runHandler!({
			conversationId: "c7",
			clientId: "client_browser_tab1",
			runId: "pr-qq-9",
			type: "message",
			message: { role: "assistant", content: "磁盘还剩 42GB。" },
		});
		await runHandler!({
			conversationId: "c7",
			clientId: "client_browser_tab1",
			runId: "pr-qq-9",
			type: "run_end",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/channels/c_123/messages"),
			expect.objectContaining({ body: expect.stringContaining("磁盘还剩 42GB") }),
		);

		await bridge.stop();
		vi.unstubAllGlobals();
	});
});

describe("QQ 入站投递账本（host.inbox）", () => {
	function makeInbox(overrides: { duplicateReason?: "done" | "in-flight" | "dead" } = {}) {
		const seen = new Set<string>();
		const completed: { key: string; result?: unknown }[] = [];
		const failed: string[] = [];
		return {
			completed,
			failed,
			inbox: {
				claim: (key: string) => {
					if (seen.has(key) || overrides.duplicateReason) {
						return { id: key, status: "duplicate", attempts: 1, reason: overrides.duplicateReason ?? "done" };
					}
					seen.add(key);
					return { id: key, status: "new", attempts: 1 };
				},
				complete: (key: string, result?: unknown) => completed.push({ key, result }),
				fail: (key: string) => failed.push(key),
				pending: () => [],
				dead: () => [],
			},
		};
	}

	it("同一 message id 只投递一次，成功后 complete 记账（带 conversationId/runId）", async () => {
		const { inbox, completed } = makeInbox();
		const chatSpy = vi.fn(async () => ({ conversationId: "c9", clientId: "plugin:qq:d", runId: "pr-1" }));
		const bridge = new QqBotBridge({ host: { chat: chatSpy, inbox }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.replyMessage = vi.fn(async () => {});
		const msg = { id: "m1", channel_id: "c1", author: { id: "u1", bot: false }, content: "你好" };

		await bridge.onInboundMessage(msg, "AT_MESSAGE_CREATE");
		await bridge.onInboundMessage(msg, "AT_MESSAGE_CREATE");

		expect(chatSpy).toHaveBeenCalledTimes(1);
		expect(completed).toEqual([{ key: "msg:AT_MESSAGE_CREATE:m1", result: { conversationId: "c9", runId: "pr-1" } }]);
	});

	it("账本判定 duplicate（在处理/已死信）时完全跳过处理", async () => {
		const { inbox } = makeInbox({ duplicateReason: "in-flight" });
		const chatSpy = vi.fn();
		const bridge = new QqBotBridge({ host: { chat: chatSpy, inbox }, getConfig: () => ({ allowAllSenders: true }) });
		await bridge.onInboundMessage(
			{ id: "m2", channel_id: "c1", author: { id: "u1", bot: false }, content: "hi" },
			"AT_MESSAGE_CREATE",
		);
		expect(chatSpy).not.toHaveBeenCalled();
	});

	it("老宿主（无 host.inbox）回退到内存去重，同一 id 仍只处理一次", async () => {
		const chatSpy = vi.fn(async () => ({ conversationId: "c9", clientId: "plugin:qq:d", runId: "pr-2" }));
		const bridge = new QqBotBridge({ host: { chat: chatSpy }, getConfig: () => ({ allowAllSenders: true }) });
		bridge.replyMessage = vi.fn(async () => {});
		const msg = { id: "m3", channel_id: "c1", author: { id: "u1", bot: false }, content: "hi" };
		await bridge.onInboundMessage(msg, "AT_MESSAGE_CREATE");
		await bridge.onInboundMessage(msg, "AT_MESSAGE_CREATE");
		expect(chatSpy).toHaveBeenCalledTimes(1);
	});
});

describe("QQ Gateway 连接韧性（限流根因）", () => {
	class FakeWebSocket {
		static instances: FakeWebSocket[] = [];
		url: string;
		readyState = 0;
		closed = false;
		onopen: ((ev?: any) => void) | null = null;
		onmessage: ((ev?: any) => void) | null = null;
		onerror: ((ev?: any) => void) | null = null;
		onclose: ((ev?: any) => void) | null = null;
		constructor(url: string) {
			this.url = url;
			FakeWebSocket.instances.push(this);
		}
		send() {}
		close() {
			this.closed = true;
			this.readyState = 3;
		}
	}

	function makeBridge(extraHost: Record<string, any> = {}) {
		const bridge = new QqBotBridge({
			host: { ...extraHost } as any,
			getConfig: () => ({ allowAllSenders: true, appId: "102030", clientSecret: "mock_secret" }),
			log: () => {},
		});
		bridge.accessToken = "token_cached";
		bridge.tokenExpiresAt = Date.now() + 3600 * 1000;
		bridge.tokenAppId = "102030";
		return bridge;
	}

	it("/gateway 的 URL 在缓存期内复用：重连不再每次多打一次接口", async () => {
		FakeWebSocket.instances = [];
		vi.stubGlobal("WebSocket", FakeWebSocket);
		const fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ url: "wss://gateway.test/ws" }),
		});
		vi.stubGlobal("fetch", fetchMock);

		const bridge = makeBridge();
		try {
			await bridge.connectGateway();
			expect(FakeWebSocket.instances).toHaveLength(1);
			await bridge.connectGateway();
			expect(FakeWebSocket.instances).toHaveLength(2);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			// 旧 socket 被替换后关闭，它的 onclose 不得再排重连（否则 stop→start 会多出一条连接）
			expect(FakeWebSocket.instances[0]!.closed).toBe(true);
			bridge.running = true;
			FakeWebSocket.instances[0]!.onclose?.({ code: 1006, reason: "stale" });
			expect(bridge.reconnectTimer).toBeNull();
		} finally {
			await bridge.stop();
			vi.unstubAllGlobals();
		}
	});

	it("限流（100017）时退避至少 60s，且同一时刻只保留一个重连定时器", () => {
		vi.useFakeTimers();
		const logs: string[] = [];
		const bridge = new QqBotBridge({
			host: {} as any,
			getConfig: () => ({ allowAllSenders: true, appId: "1", clientSecret: "s" }),
			log: (_level: string, msg: string) => logs.push(msg),
		});
		try {
			bridge.running = true;
			(bridge.status as any).lastError = "接口调用超过频率限制 (100017)";
			bridge.scheduleReconnect("Gateway close 1006");
			expect(bridge.reconnectTimer).not.toBeNull();
			const delay = Number(/reconnect in (\d+)s/.exec(logs.at(-1) || "")?.[1]);
			expect(delay).toBeGreaterThanOrEqual(60);

			bridge.scheduleReconnect("Gateway close 1006");
			expect(logs.filter((line) => line.includes("reconnect in"))).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stop() 能真正取消已排队重连并释放单实例锁", async () => {
		vi.useFakeTimers();
		const dir = mkdtempSync(join(tmpdir(), "qq-lock-"));
		const bridge = makeBridge({ dataDir: dir });
		try {
			bridge.running = true;
			expect((bridge.acquireInstanceLock() as any).ok).toBe(true);
			const connectSpy = vi.spyOn(bridge, "connectGateway").mockResolvedValue(undefined);
			bridge.scheduleReconnect("Gateway close 1006");
			expect(bridge.reconnectTimer).not.toBeNull();
			await bridge.stop();
			expect(bridge.reconnectTimer).toBeNull();
			await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
			expect(connectSpy).not.toHaveBeenCalled();
			expect(bridge.instanceLockPath).toBe("");
		} finally {
			vi.useRealTimers();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("同一 AppID 只允许一个宿主长连：第二个实例拿不到锁并说明占用方", () => {
		const dir = mkdtempSync(join(tmpdir(), "qq-lock-"));
		const first = makeBridge({ dataDir: dir });
		const second = makeBridge({ dataDir: dir });
		try {
			expect((first.acquireInstanceLock() as any).ok).toBe(true);
			const blocked = second.acquireInstanceLock() as any;
			expect(blocked.ok).toBe(false);
			expect(blocked.message).toContain(String(process.pid));
			first.releaseInstanceLock();
			expect((second.acquireInstanceLock() as any).ok).toBe(true);
			second.releaseInstanceLock();
		} finally {
			first.releaseInstanceLock();
			second.releaseInstanceLock();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("陈旧锁（持锁进程已死）可被接管，接管后锁内容是接管者身份", () => {
		const dir = mkdtempSync(join(tmpdir(), "qq-lock-"));
		const bridge = makeBridge({ dataDir: dir });
		try {
			const lockPath = (bridge as any).instanceLockFile();
			expect(lockPath).toBeTruthy();
			mkdirSync(dirname(lockPath), { recursive: true });
			writeFileSync(
				lockPath,
				JSON.stringify({ pid: 2_000_000_000, instanceId: "ghost-instance", appId: "102030", port: "", at: 1 }),
			);
			const res = bridge.acquireInstanceLock() as any;
			expect(res.ok).toBe(true);
			expect(bridge.instanceLockPath).toBe(lockPath);
			const owner = JSON.parse(readFileSync(lockPath, "utf8"));
			expect(owner.instanceId).toBe((bridge as any).instanceId);
			expect(owner.pid).toBe(process.pid);
		} finally {
			bridge.releaseInstanceLock();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("QQ 空白名单安全默认", () => {
	it("空名单且未显式放行时拒绝所有人", async () => {
		const chat = vi.fn();
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({}) });
		bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
		await bridge.onInboundMessage({ id: "m1", author: { id: "u1" }, content: "hi" }, "C2C_MESSAGE_CREATE");
		expect(chat).not.toHaveBeenCalled();
	});
});

describe("QQ 群全量消息下的 @ 过滤", () => {
	const groupEvent = (content: string) => ({
		id: `m-${content}`,
		content,
		group_openid: "g1",
		author: { id: "u1", member_openid: "u1" },
	});

	function makeBridge(cfg: Record<string, unknown> = {}) {
		const chat = vi.fn(async (_req: any) => ({ conversationId: "c-qq", runId: "r-qq" }));
		const bridge = new QqBotBridge({
			host: { chat, getActiveConversation: () => null },
			getConfig: () => ({ allowAllSenders: true, workspace: "", ...cfg }),
		});
		bridge.replyMessage = vi.fn().mockResolvedValue(undefined);
		(bridge as any).botUser = { id: "123456" };
		return { bridge, chat };
	}

	it("mentionsBot 只认 @ 当前机器人", () => {
		expect(mentionsBot("<@!123456> 你好", "123456")).toBe(true);
		expect(mentionsBot("<@123456> 你好", "123456")).toBe(true);
		expect(mentionsBot("你好", "123456")).toBe(false);
		expect(mentionsBot("<@!999> 你好", "123456")).toBe(false);
		// 还没拿到 botId（READY 之前）：事件只会在 @ 场景下发，按「提到了」放行。
		expect(mentionsBot("你好", "")).toBe(true);
	});

	it("默认只回 @ 我的群消息，全量消息被过滤掉", async () => {
		const { bridge, chat } = makeBridge();
		await bridge.onInboundMessage(groupEvent("大家好"), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).not.toHaveBeenCalled();
	});

	it("关掉 requireMention 后全量群消息都进回合", async () => {
		const { bridge, chat } = makeBridge({ requireMention: false });
		await bridge.onInboundMessage(groupEvent("大家好"), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("@ 我的群消息在两种配置下都进回合", async () => {
		const { bridge, chat } = makeBridge();
		bridge.speakerLabels.set("g1:u1", { label: "小明", at: Date.now() });
		await bridge.onInboundMessage(groupEvent("<@!123456> 看下这个"), "GROUP_AT_MESSAGE_CREATE");
		expect(chat).toHaveBeenCalledTimes(1);
		expect(chat.mock.calls[0]?.[0]).toMatchObject({ text: "【小明】看下这个" });
	});
});

/**
 * 真实事件形状的回归守卫（issue：私聊白名单已放行，机器人却一条都不回）。
 *
 * 宿主 `chatFromPlugin` 回的 `runId`（`pr-…`）是**插件侧关联句柄**；真正的 `PluginRunEvent`
 * 由引擎发出，只带 `conversationId` / `clientId` / `sessionId`（pi 引擎连 `runId` 都没有，
 * universal 引擎带的是**它自己的**轮次 id）。以前路由逻辑把 `pr-…` 当成运行身份铺进
 * `pendingRuns` / `runIdIndex`，于是真实事件永远匹配不回来：消息进来、白名单放行、
 * 起轮成功，然后**所有事件被静默丢掉**——不回包，也没有任何 warn 日志。
 */
describe("QQ 真实事件形状（无插件侧 runId）", () => {
	function makeRealisticBridge() {
		const accountId = peerAccountId("dm:u1");
		const receipt = {
			conversationId: "c-real-1",
			clientId: `plugin:qq:${accountId}`,
			sessionId: "/data/keel/sessions/2026-12-09T09-00-00-abc.jsonl",
			runId: "pr-8f2a1c", // 插件侧句柄：事件里永远不会出现
		};
		const chat = vi.fn(async () => receipt);
		const bridge = new QqBotBridge({
			host: { chat },
			getConfig: () => ({ allowAllSenders: true }),
		});
		const reply = vi.fn(async (_target: Record<string, unknown>, _text: string) => {});
		bridge.replyMessage = reply;
		/**
		 * 引擎侧真实事件：没有插件侧 runId。注意 `sessionId` 与 receipt 的**不同形**——
		 * receipt 给的是会话文件路径（`conv.meta.sessionFile`），SDK 事件给的是 `manager.getSessionId()`。
		 */
		const engineEvent = (type: string, extra: Record<string, unknown> = {}) => ({
			type,
			conversationId: receipt.conversationId,
			clientId: receipt.clientId,
			sessionId: "3f6c1d20-sdk-session-id",
			at: Date.now(),
			...extra,
		});
		return { bridge, chat, reply, engineEvent };
	}

	it("私聊一轮：run_start → message → run_end 能回包", async () => {
		const { bridge, reply, engineEvent } = makeRealisticBridge();
		try {
			await bridge.driveAuthor("u1", "你好", { userOpenid: "u1" });
			await bridge.handleRunEvent(engineEvent("run_start"));
			await bridge.handleRunEvent(
				engineEvent("message", { message: { role: "assistant", content: "你好呀，我是 keel" } }),
			);
			await bridge.handleRunEvent(engineEvent("run_end"));
			expect(reply).toHaveBeenCalledTimes(1);
			expect(reply.mock.calls[0][1]).toBe("你好呀，我是 keel");
			expect(bridge.pendingRuns.size).toBe(0);
		} finally {
			await bridge.stop();
		}
	});

	it("universal 引擎带自己的 runId 时也能回包（用会话身份归属，不拿宿主句柄比对）", async () => {
		const { bridge, reply, engineEvent } = makeRealisticBridge();
		try {
			await bridge.driveAuthor("u1", "你好", { userOpenid: "u1" });
			await bridge.handleRunEvent(engineEvent("run_start", { runId: "run-engine-1" }));
			await bridge.handleRunEvent(
				engineEvent("message", { runId: "run-engine-1", message: { role: "assistant", content: "回答" } }),
			);
			await bridge.handleRunEvent(engineEvent("run_end", { runId: "run-engine-1" }));
			expect(reply).toHaveBeenCalledTimes(1);
			expect(reply.mock.calls[0][1]).toBe("回答");
		} finally {
			await bridge.stop();
		}
	});

	it("同一会话里迟到的旧轮事件不许投给新的一轮", async () => {
		const { bridge, reply, engineEvent } = makeRealisticBridge();
		try {
			await bridge.driveAuthor("u1", "第一轮", { userOpenid: "u1" });
			await bridge.handleRunEvent(engineEvent("run_start", { runId: "run-engine-1" }));
			await bridge.handleRunEvent(engineEvent("run_end", { runId: "run-engine-1" }));
			reply.mockClear();
			await bridge.driveAuthor("u1", "第二轮", { userOpenid: "u1" });
			await bridge.handleRunEvent(engineEvent("run_start", { runId: "run-engine-2" }));
			// 上一轮的迟到事件（runId 属于已结束的那一轮）不许混进这一轮
			await bridge.handleRunEvent(
				engineEvent("message", { runId: "run-engine-1", message: { role: "assistant", content: "旧答案" } }),
			);
			await bridge.handleRunEvent(
				engineEvent("message", { runId: "run-engine-2", message: { role: "assistant", content: "新答案" } }),
			);
			await bridge.handleRunEvent(engineEvent("run_end", { runId: "run-engine-2" }));
			expect(reply.mock.calls.map((call: any[]) => call[1])).toEqual(["新答案"]);
		} finally {
			await bridge.stop();
		}
	});
});

/**
 * 端到端：**真实**引擎事件发射器（`subscribePluginSessionEvents`）→ **真实** QQ 桥接。
 *
 * 这条用例存在的理由：前面那些用例里的"引擎事件"都是手写的，形状一旦写错（多带一个
 * `runId`、`sessionId` 恰好与 receipt 同形）就会替产品掩盖真 bug —— QQ「一条都不回」
 * 正是这样活了很久。这里两边都是产品代码，事件形状由发射器说了算。
 */
describe("真实发射器 → QQ 桥接（端到端）", () => {
	it("pi 引擎一轮：agent_start / agent_end 能变成 QQ 回包", async () => {
		const { subscribePluginSessionEvents } = await import("../../server/core/runtime/app/plugin-engine-hooks.js");
		const accountId = peerAccountId("dm:u9");
		const conv = { id: "c-e2e", meta: {} } as any;
		const chat = vi.fn(async () => ({
			conversationId: conv.id,
			clientId: `plugin:qq:${accountId}`,
			// 真实口味：新会话还没有会话文件时，宿主回的是 conversationId
			sessionId: conv.id,
			runId: "pr-e2e",
		}));
		const bridge = new QqBotBridge({ host: { chat }, getConfig: () => ({ allowAllSenders: true }) });
		const reply = vi.fn(async (_target: Record<string, unknown>, _text: string) => {});
		bridge.replyMessage = reply;

		let emit: ((ev: any) => void) | null = null;
		const session = {
			subscribe: (fn: (ev: any) => void) => {
				emit = fn;
				return () => {};
			},
			getLastAssistantText: () => "你好呀，我是 keel",
		};
		const off = subscribePluginSessionEvents({
			session,
			conv,
			clientId: `plugin:qq:${accountId}`,
			// SDK 侧的会话 id 与上面的 receipt 不同形（真实现就是两套值）
			sessionId: "sdk-session-xyz",
			onChange: () => {},
			onRunEvent: (ev) => void bridge.handleRunEvent(ev),
		});
		try {
			await bridge.driveAuthor("u9", "你好", { userOpenid: "u9" });
			emit!({ type: "agent_start" });
			emit!({ type: "agent_end" });
			expect(reply).toHaveBeenCalledTimes(1);
			expect(reply.mock.calls[0][1]).toBe("你好呀，我是 keel");
			expect(bridge.pendingRuns.size).toBe(0);
		} finally {
			off();
			await bridge.stop();
		}
	});
});
