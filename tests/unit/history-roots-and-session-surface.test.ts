import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HistoryRoots } from "../../server/core/runtime/app/history-roots.js";
import { createSessionEntityHandlers } from "../../server/core/runtime/domains/sessions/entity.js";
import { createSessionSurface } from "../../server/core/runtime/app/session-surface.js";
import { Conversation, ConversationRegistry } from "../../server/core/runtime/kernel/conversation/index.js";
import type { ServerMessage } from "../../server/core/runtime/protocol.js";

describe("HistoryRoots · 按项目隔离 learnedRoot", () => {
	it("打开项目 A 的会话文件后切到项目 B，不会把项目 A 的会话目录串给项目 B", () => {
		let cwd = "/repo/proj-a";
		const roots = new HistoryRoots(
			() => "/data",
			() => cwd,
		);

		roots.noteSessionFile("/custom-sessions/proj-a/2026-11-29_abc.jsonl", "/repo/proj-a");
		expect(roots.root()).toBe("/custom-sessions/proj-a");
		expect(roots.rootFor("/repo/proj-a")).toBe("/custom-sessions/proj-a");

		cwd = "/repo/proj-b";
		const rootB = roots.root();
		expect(rootB).not.toBe("/custom-sessions/proj-a");
		expect(roots.rootFor("/repo/proj-b")).toBe(rootB);
		expect(roots.rootFor("/repo/proj-a")).toBe("/custom-sessions/proj-a");
	});
});

describe("HistoryRoots · 扁平会话根（PI_CODING_AGENT_SESSION_DIR）", () => {
	const withFlatRoot = <T>(value: string, run: () => T): T => {
		const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = value;
		try {
			return run();
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = prev;
		}
	};

	it("非当前项目也认这个根，并回 matchCwd 让调用方按归属过滤", () => {
		// 以前只有「目标 = 当前 cwd」才认扁平根，展开别的项目扫到的是推导出来的空目录 → 永远空列表。
		const flat = mkdtempSync(join(tmpdir(), "pi-flat-root-"));
		try {
			const roots = new HistoryRoots(
				() => "/data",
				() => "/repo/current",
			);
			const other = withFlatRoot(flat, () => roots.resolveFor("/repo/other"));
			expect(other).toEqual({ root: resolve(flat), matchCwd: "/repo/other" });
			// 当前项目同口径（不再分叉）
			const current = withFlatRoot(flat, () => roots.resolveFor("/repo/current"));
			expect(current).toEqual({ root: resolve(flat), matchCwd: "/repo/current" });
		} finally {
			rmSync(flat, { recursive: true, force: true });
		}
	});

	it("扁平根下存在分项目子目录时优先用它（单项目目录，不需要过滤）", () => {
		// SDK 两种摆放都出现过（`session-parser` 同口径）：有子目录就用子目录，否则才靠 cwd 过滤。
		const flat = mkdtempSync(join(tmpdir(), "pi-flat-sub-"));
		try {
			const roots = new HistoryRoots(
				() => "/data",
				() => "/repo/current",
			);
			const derived = roots.rootFor("/repo/other");
			expect(derived).toBeTruthy();
			mkdirSync(join(flat, basename(derived!)), { recursive: true });
			const scan = withFlatRoot(flat, () => roots.resolveFor("/repo/other"));
			expect(scan.root).toBe(join(flat, basename(derived!)));
			expect(scan.matchCwd).toBeUndefined();
		} finally {
			rmSync(flat, { recursive: true, force: true });
		}
	});
});

describe("SessionSurface · 行归属与重绑顺序", () => {
	it("有 sessionFile 但消息数为 0 或尚未出现在已下发历史列表中时，rowKind 保持 open", () => {
		const registry = new ConversationRegistry<Conversation>();
		const conv = new Conversation({
			id: "c1",
			clientId: "client-1",
			kind: "user",
			cwd: "/repo/a",
			sessionFile: "/sessions/a/new.jsonl",
			createdAt: 1,
		});
		registry.add(conv);
		registry.activate("c1");

		const sent: ServerMessage[] = [];
		let knownInHistory = false;
		let msgCount = 0;

		const surface = createSessionSurface({
			clientId: "client-1",
			registry,
			sessions: {
				ensure: async () => ({}),
				close: () => {},
				get: () => ({ session: { messages: new Array(msgCount).fill({}), isStreaming: false } }) as never,
			} as never,
			transport: () => ({
				send: (msg) => sent.push(msg),
				isClosed: () => false,
			}),
			cwd: () => "/repo/a",
			roots: () => [],
			setWorkspace: () => {},
			createConversation: (init) =>
				new Conversation({
					id: "c2",
					clientId: "client-1",
					kind: "user",
					cwd: init.cwd ?? "/repo/a",
					...(init.sessionFile ? { sessionFile: init.sessionFile } : {}),
					createdAt: 2,
				}),
			frames: { flush: () => {} },
			onActivated: () => {},
			notice: () => {},
			isClosed: () => false,
			hasSentHistoryRow: () => knownInHistory,
		});

		surface.conversations().push();
		let frame = sent.at(-1) as Extract<ServerMessage, { type: "conversations" }>;
		expect(frame.conversations).toEqual([]);

		// 有了消息但 sessions 帧还没下发时，仍保持 open，避免对话在空窗期消失
		msgCount = 2;
		surface.conversations().push();
		frame = sent.at(-1) as Extract<ServerMessage, { type: "conversations" }>;
		expect(frame.conversations[0]?.rowKind).toBe("open");

		// 客户端收到 sessions 帧后，才交棒给 history
		knownInHistory = true;
		surface.conversations().push();
		frame = sent.at(-1) as Extract<ServerMessage, { type: "conversations" }>;
		expect(frame.conversations[0]?.rowKind).toBe("history");
	});

	it("打开的既有转录不带修改时间（打开不是编辑），跑过一轮才带用户开轮的时间", () => {
		const registry = new ConversationRegistry<Conversation>();
		const conv = new Conversation({
			id: "c-opened",
			clientId: "client-1",
			kind: "user",
			cwd: "/repo/a",
			title: "旧对话",
			sessionFile: "/sessions/a/old.jsonl",
			createdAt: 9_000,
		});
		registry.add(conv);
		registry.activate("c-opened");

		const sent: ServerMessage[] = [];
		const surface = createSessionSurface({
			clientId: "client-1",
			registry,
			sessions: {
				ensure: async () => ({}),
				close: () => {},
				get: () => ({ session: { messages: [{}, {}], isStreaming: false } }) as never,
			} as never,
			transport: () => ({ send: (msg) => sent.push(msg), isClosed: () => false }),
			cwd: () => "/repo/a",
			roots: () => [],
			setWorkspace: () => {},
			createConversation: () => conv,
			frames: { flush: () => {} },
			onActivated: () => {},
			notice: () => {},
			isClosed: () => false,
			// 从侧栏点开一条已关闭的会话：它已经由历史行代表（rowKind=history）——
			// 但对话对象自己的修改时间也会被左栏当成同一份位置的时间，所以这里同样不能编。
			hasSentHistoryRow: () => true,
		});
		const frame = () => sent.at(-1) as Extract<ServerMessage, { type: "conversations" }>;

		surface.conversations().push();
		expect(frame().conversations[0]).toMatchObject({ id: "c-opened", rowKind: "history" });
		// 左栏拿不到真实编辑时间的会话就按既有位置排：不会「一打开就置顶」。
		expect(frame().conversations[0]?.modified).toBeUndefined();

		conv.beginTurn(10_000);
		conv.endTurn(12_000);
		surface.conversations().push();
		// 跑过一轮后带的是**用户开轮的时刻**：回合收尾是引擎把话说完了，不是用户编辑，
		// 否则多个对话同时跑时每个回合结束都会把那一行顶到左栏最上面。
		expect(frame().conversations[0]?.modified).toBe(10_000);
	});

	it("switchSession 跨项目重绑时，先更新 workspace 与 noteSessionFile，再 flush/pushSessions", async () => {
		const dir = mkdtempSync(join(tmpdir(), "keel-surface-rebind-"));
		const targetFile = join(dir, "target.jsonl");
		writeFileSync(
			targetFile,
			`${JSON.stringify({ type: "session", version: 3, id: "s-b", timestamp: new Date().toISOString(), cwd: "/repo/b" })}\n`,
		);
		try {
			const registry = new ConversationRegistry<Conversation>();
			const c1 = new Conversation({ id: "c1", clientId: "client-1", kind: "user", cwd: "/repo/a", createdAt: 1 });
			registry.add(c1);
			registry.activate("c1");

			let currentCwd = "/repo/a";
			const events: string[] = [];

			const surface = createSessionSurface({
				clientId: "client-1",
				registry,
				sessions: {
					ensure: async () => ({}),
					close: () => {},
					get: () => undefined,
				} as never,
				cwd: () => currentCwd,
				roots: () => [],
				setWorkspace: (cwd) => {
					currentCwd = cwd;
					events.push(`setWorkspace:${cwd}`);
				},
				noteSessionFile: (file, cwd) => {
					events.push(`noteSessionFile:${cwd}:${file}`);
				},
				createConversation: (init) => {
					const conv = new Conversation({
						id: "c2",
						clientId: "client-1",
						kind: "user",
						cwd: init.cwd ?? "/repo/a",
						...(init.sessionFile ? { sessionFile: init.sessionFile } : {}),
						createdAt: 2,
					});
					registry.add(conv);
					return conv;
				},
				frames: {
					flush: () => {
						events.push(`flush:${currentCwd}`);
					},
					pushSessions: () => {
						events.push(`pushSessions:${currentCwd}`);
					},
					pushConversations: () => {
						events.push(`pushConversations:${currentCwd}`);
					},
					pushProjects: () => {
						events.push(`pushProjects:${currentCwd}`);
					},
				},
				onActivated: (id) => events.push(`onActivated:${id}:${currentCwd}`),
				notice: (level, text) => events.push(`notice:${level}:${text}`),
				isClosed: () => false,
				isAllowedPath: () => true,
			});

			await surface.entity().switchSession(targetFile);

			const setIdx = events.indexOf("setWorkspace:/repo/b");
			const noteIdx = events.indexOf(`noteSessionFile:/repo/b:${targetFile}`);
			const flushIdx = events.indexOf("flush:/repo/b");
			const pushSessIdx = events.indexOf("pushSessions:/repo/b");

			expect(events).toContain("setWorkspace:/repo/b");
			expect(setIdx).toBeGreaterThanOrEqual(0);
			expect(noteIdx).toBeGreaterThanOrEqual(0);
			expect(flushIdx).toBeGreaterThan(setIdx);
			expect(pushSessIdx).toBeGreaterThan(setIdx);
			expect(pushSessIdx).toBeGreaterThan(noteIdx);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("打开别的项目的转录时，历史根记到那份转录自己的 cwd（不是当前项目）", async () => {
		// 历史根是按项目 key 存的一次写入就永久生效：记错项目等于把那个项目的历史列表永久改成刷别人的目录。
		const dir = mkdtempSync(join(tmpdir(), "pi-learned-root-"));
		const transcript = join(dir, "2026-01-01_abc.jsonl");
		writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "s1", cwd: "/repo/owner" })}\n`);

		const registry = new ConversationRegistry<Conversation>();
		const active = new Conversation({
			id: "c-active",
			clientId: "client-1",
			kind: "user",
			cwd: "/repo/current",
			createdAt: 1,
		});
		registry.add(active);
		registry.activate("c-active");

		const learned: { file?: string; cwd?: string }[] = [];
		const handlers = createSessionEntityHandlers({
			registry,
			// 用户当前打开的项目是 /repo/current，而这份转录属于 /repo/owner
			cwd: () => "/repo/current",
			rebind: async ({ sessionFile }) => ({
				conversation: new Conversation({
					id: "c-opened",
					clientId: "client-1",
					kind: "user",
					cwd: "/repo/owner",
					sessionFile,
					createdAt: 2,
				}),
			}),
			noteSessionFile: (file, cwd) => learned.push({ file, cwd }),
			frames: { flush: () => {} },
			notice: () => {},
		});

		try {
			await handlers.switchSession(transcript);
			expect(learned).toEqual([{ file: transcript, cwd: "/repo/owner" }]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
