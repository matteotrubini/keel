import { describe, expect, it, vi } from "vitest";
import { ClientRuntime, type ClientRuntimeOptions } from "../../server/core/runtime/app/client-runtime.js";
import { CoreEngineNotReadyError } from "../../server/core/runtime/app/core-engine.js";
import { applyQueueUpdateEvent } from "../../server/core/runtime/app/session-compaction.js";
import type { ClockPort } from "../../server/core/runtime/contracts/ports.js";
import type { ServerMessage } from "../../server/protocol.js";
import type { SnapshotProductBuilder } from "../../server/core/runtime/domains/snapshots/index.js";
import { WebUIContext } from "../../server/webui-context.js";
import { fakeUiBridgePort } from "../helpers/ui-bridge.js";

function fakeClock(): ClockPort & { advance(ms: number): void } {
	let now = 1_000;
	const timers: Array<{ at: number; fn: () => void }> = [];
	return {
		now: () => now,
		after: (ms, fn) => {
			const entry = { at: now + ms, fn };
			timers.push(entry);
			return () => {
				const idx = timers.indexOf(entry);
				if (idx >= 0) timers.splice(idx, 1);
			};
		},
		advance(ms: number) {
			now += ms;
			for (const timer of [...timers]) {
				if (timer.at <= now) {
					timer.fn();
					const idx = timers.indexOf(timer);
					if (idx >= 0) timers.splice(idx, 1);
				}
			}
		},
	};
}

function fakeTransport() {
	const sent: ServerMessage[] = [];
	let closed = false;
	return {
		sent,
		close: () => {
			closed = true;
		},
		port: {
			send: (msg: ServerMessage) => void sent.push(msg),
			isClosed: () => closed,
		},
	};
}

function builders(): SnapshotProductBuilder & { product: ReturnType<typeof vi.fn> } {
	// 生产者只产内容：帧（全量 / 增量 / 不发）由宿主侧出帧闸决定。
	const product = vi.fn(
		(frame: { conversationId: string; rev: number }) =>
			({
				conversationId: frame.conversationId,
				rev: frame.rev,
				contentKey: `k${frame.rev}`,
				light: { rev: frame.rev, conversationId: frame.conversationId, messages: undefined },
				messages: [],
				ids: [],
			}) as never,
	);
	return { product } as never;
}

function makeRuntime(overrides: Partial<ClientRuntimeOptions> = {}) {
	const clock = fakeClock();
	const transport = fakeTransport();
	const build = builders();
	const runtime = new ClientRuntime({
		clientId: "client-1",
		cwd: "/work",
		workspaceRoots: ["/work"],
		env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
		clock,
		transport: transport.port,
		builders: build,
		...overrides,
	});
	return { runtime, clock, transport, build };
}

describe("app · ClientRuntime 组合根", () => {
	it("建档即激活，activeConversationId 透出给 DispatchSession", () => {
		const { runtime } = makeRuntime();
		expect(runtime.activeConversationId()).toBeUndefined();
		const conv = runtime.createConversation({ id: "c1", kind: "user", createdAt: 10 });
		expect(conv.meta.clientId).toBe("client-1");
		expect(conv.meta.cwd).toBe("/work");
		expect(runtime.activeConversationId()).toBe("c1");
		const cs = runtime.handlers();
		expect(cs.activeConversationId?.()).toBe("c1");
		expect(cs.cwd).toBe("/work");
		expect(cs.workspaceRoots).toEqual(["/work"]);
	});

	it("streaming / pending 计数来自聚合自身状态", () => {
		const { runtime } = makeRuntime();
		const a = runtime.createConversation({ id: "a", kind: "user", createdAt: 1 });
		const b = runtime.createConversation({ id: "b", kind: "user", createdAt: 2 });
		expect(runtime.streamingCount()).toBe(0);
		a.beginTurn(50);
		expect(runtime.streamingCount()).toBe(1);
		b.queues.enqueue("steer", "排队一");
		b.queues.enqueue("followUp", "排队二");
		expect(runtime.pendingCount()).toBe(2);
		a.endTurn(60);
		expect(runtime.streamingCount()).toBe(0);
	});

	it("运行中入队时把当前轮图片、附件与稳定 id 一起记进队列快照", async () => {
		const fakeSession = {
			dispose: () => {},
			prompt: async (_text: string, options: { preflightResult?: (value: string) => void }) => {
				options.preflightResult?.("queued");
			},
		};
		const sessions = {
			ensure: async (conv: { beginTurn(now: number): void }) => {
				conv.beginTurn(1);
				return { session: fakeSession };
			},
			get: () => ({ session: fakeSession }),
		};
		const { runtime } = makeRuntime({ sessions: sessions as never });
		const imageRef = { attachmentHash: "a".repeat(64), mimeType: "image/png", name: "shot.png" };
		const attachment = {
			path: "",
			name: "shot.png",
			mimeType: "image/png",
			attachmentHash: imageRef.attachmentHash,
			attachmentUrl: `/api/attachment/${imageRef.attachmentHash}`,
		};

		await runtime.feedTurn({
			text: "看图插话",
			visibleText: "看图插话",
			images: [{ type: "image", data: "img", mimeType: "image/png" }],
			queuedImages: [imageRef],
			attachments: [attachment],
		});

		const conv = runtime.registry.activeConv()!;
		expect(conv.queues.entries("steer")[0]).toMatchObject({
			text: "看图插话",
			images: [imageRef],
			attachments: [attachment],
		});
		expect(conv.queues.entries("steer")[0]).not.toHaveProperty("attachments.0.imageData");
		expect(conv.queues.entries("steer")[0]?.id).toBeTruthy();
	});

	it("SDK 先发 queue_update 再回调 preflightResult('queued') 时，队列快照只保留一份条目", async () => {
		const fakeSession = {
			dispose: () => {},
			prompt: async (text: string, options: { preflightResult?: (value: string) => void }) => {
				const active = runtime.registry.activeConv()!;
				applyQueueUpdateEvent(active, { type: "queue_update", steering: [text], followUp: [] });
				options.preflightResult?.("queued");
			},
		};
		const sessions = {
			ensure: async (conv: { beginTurn(now: number): void }) => {
				conv.beginTurn(1);
				return { session: fakeSession };
			},
			get: () => ({ session: fakeSession }),
		};
		const { runtime } = makeRuntime({ sessions: sessions as never });
		const imageRef = { attachmentHash: "a".repeat(64), mimeType: "image/png", name: "shot.png" };
		const attachment = {
			path: "",
			name: "shot.png",
			mimeType: "image/png",
			attachmentHash: imageRef.attachmentHash,
			attachmentUrl: `/api/attachment/${imageRef.attachmentHash}`,
		};

		await runtime.feedTurn({
			text: "sad",
			clientId: "cli-sad-1",
			visibleText: "sad",
			images: [{ type: "image", data: "img", mimeType: "image/png" }],
			queuedImages: [imageRef],
			attachments: [attachment],
		});

		const conv = runtime.registry.activeConv()!;
		expect(conv.queues.entries("steer")).toHaveLength(1);
		expect(conv.queues.entries("steer")[0]).toMatchObject({
			clientId: "cli-sad-1",
			text: "sad",
			images: [imageRef],
			attachments: [attachment],
		});
		expect(conv.queues.view().entries.steering[0]?.clientId).toBe("cli-sad-1");
	});

	it("智能混合打断：纯流式吐字期插队自动 abort 并立即开启新轮；工具执行期走 steer 不打断工具", async () => {
		let releaseFirstTurn: (() => void) | undefined;
		let abortedCount = 0;
		const calls: Array<{ text: string; deliverAs?: string }> = [];
		const fakeSession = {
			dispose: () => {},
			abort: async () => {
				abortedCount += 1;
				releaseFirstTurn?.();
			},
			prompt: async (
				text: string,
				options: { streamingBehavior?: string; preflightResult?: (value: string) => void },
			) => {
				calls.push({ text, deliverAs: options.streamingBehavior });
				if (text === "first") {
					await new Promise<void>((resolve) => {
						releaseFirstTurn = resolve;
					});
					return;
				}
				if (text === "steer-in-tool") {
					const active = runtime.registry.activeConv()!;
					applyQueueUpdateEvent(active, { type: "queue_update", steering: [text], followUp: [] });
					options.preflightResult?.("queued");
					return;
				}
				if (text === "tool-turn") {
					await new Promise<void>((resolve) => {
						releaseFirstTurn = resolve;
					});
				}
			},
		};
		const sessions = {
			ensure: async () => ({ session: fakeSession }),
			get: () => ({ session: fakeSession }),
		};
		const { runtime } = makeRuntime({ sessions: sessions as never });

		// 1. 纯流式吐字期：插队触发 abort 并等待空闲后直接开启新轮
		const firstPromise = runtime.feedTurn({ text: "first", visibleText: "first" });
		await Promise.resolve();
		await runtime.feedTurn({ text: "interrupt-now", visibleText: "interrupt-now" });
		await firstPromise;
		expect(abortedCount).toBe(1);
		expect(calls.map((c) => c.text)).toEqual(["first", "interrupt-now"]);
		expect(runtime.registry.activeConv()!.queues.entries("steer")).toHaveLength(0);

		// 2. 工具执行期：有 activeTool 时走 steer，不触发 abort
		const toolTurnPromise = runtime.feedTurn({ text: "tool-turn", visibleText: "tool-turn" });
		await Promise.resolve();
		const conv = runtime.registry.activeConv()!;
		runtime.turns.trackToolEvent(conv.id, { type: "tool_execution_start", toolCallId: "tc-1" });
		await runtime.feedTurn({ text: "steer-in-tool", visibleText: "steer-in-tool", clientId: "cli-tool-steer" });
		expect(abortedCount).toBe(1);
		expect(conv.queues.entries("steer")).toHaveLength(1);
		expect(conv.queues.entries("steer")[0]?.clientId).toBe("cli-tool-steer");
		runtime.turns.trackToolEvent(conv.id, { type: "tool_execution_end", toolCallId: "tc-1" });
		releaseFirstTurn?.();
		await toolTurnPromise;
	});

	it("删除同文不同图中的一个条目后，幸存条目按自己的图片重投", async () => {
		const sendUserMessage = async () => {};
		const fakeSession = {
			dispose: () => {},
			sendUserMessage,
			clearQueue: () => ({ steering: ["看图"], followUp: [] }),
		};
		const sessions = { get: () => ({ session: fakeSession }) };
		const { runtime } = makeRuntime({ sessions: sessions as never });
		const conv = runtime.createConversation({ kind: "user" });
		conv.beginTurn(1);
		const imageA = { attachmentHash: "a".repeat(64), mimeType: "image/png" };
		const imageB = { attachmentHash: "b".repeat(64), mimeType: "image/png" };
		const imageC = { attachmentHash: "c".repeat(64), mimeType: "image/png" };
		const first = conv.queues.enqueue("steer", "看图", { images: [imageA] });
		conv.queues.enqueue("steer", "看图", { images: [imageB] });
		conv.queues.enqueue("steer", "看图", { images: [imageC] });

		await runtime.removeQueued("steer", "看图", 0, first.id);

		const survivor = conv.queues.entries("steer")[0];
		expect(conv.queues.entries("steer")).toHaveLength(2);
		expect(survivor?.images).toEqual([imageB]);

		await runtime.removeQueued("steer", survivor!.text, 0, survivor!.id);

		expect(conv.queues.entries("steer")).toHaveLength(1);
		expect(conv.queues.entries("steer")[0]?.images).toEqual([imageC]);
	});

	it("compaction parking preserves the complete multi-attachment turn", async () => {
		const imageA = { type: "image" as const, data: "image-a", mimeType: "image/png" };
		const imageB = { type: "image" as const, data: "image-b", mimeType: "image/jpeg" };
		const refA = { attachmentHash: "a".repeat(64), mimeType: "image/png", name: "a.png" };
		const refB = { attachmentHash: "b".repeat(64), mimeType: "image/jpeg", name: "b.jpg" };
		const attachmentA = { path: "", name: "a.png", mimeType: "image/png", attachmentHash: refA.attachmentHash };
		const attachmentB = { path: "", name: "b.jpg", mimeType: "image/jpeg", attachmentHash: refB.attachmentHash };
		const prompt = vi.fn(async (_text: string, options: { preflightResult?: (value: string) => void }) => {
			options.preflightResult?.("queued");
		});
		const sessions = {
			ensure: async () => ({ session: { dispose: () => {}, prompt } }),
			get: () => undefined,
		};
		const { runtime } = makeRuntime({ sessions: sessions as never });
		const conv = runtime.createConversation({ kind: "user" });
		conv.setCompaction({ reason: "manual", startedAt: 1, phase: "running" });

		await runtime.feedTurn({
			text: "first",
			visibleText: "first",
			images: [imageA],
			queuedImages: [refA],
			attachments: [attachmentA],
		});
		await runtime.feedTurn({
			text: "second",
			visibleText: "second",
			images: [imageB],
			queuedImages: [refB],
			attachments: [attachmentB],
		});

		conv.setCompaction(null);
		await runtime.drainParkedPrompts(conv.id);

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]?.[0]).toBe("first\n\nsecond");
		expect(prompt.mock.calls[0]?.[1]).toMatchObject({ images: [imageA, imageB] });
		expect(conv.queues.entries("steer")[0]).toMatchObject({
			text: "first\n\nsecond",
			images: [refA, refB],
			attachments: [attachmentA, attachmentB],
		});
	});

	it("a compaction race parks the full turn and drains it after the gate opens", async () => {
		const image = { type: "image" as const, data: "image-a", mimeType: "image/png" };
		let attempts = 0;
		const prompt = vi.fn(async (_text: string, _options?: unknown) => {
			attempts += 1;
			if (attempts === 1) throw new Error("compaction is in progress");
		});
		const sessions = {
			ensure: async () => ({ session: { dispose: () => {}, prompt } }),
			get: () => undefined,
		};
		const { runtime, transport } = makeRuntime({ sessions: sessions as never });
		const conv = runtime.createConversation({ kind: "user" });

		await runtime.feedTurn({ text: "with image", visibleText: "with image", images: [image] });
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(transport.sent.some((message) => message.type === "prompt_queued")).toBe(true);

		await runtime.drainParkedPrompts(conv.id);

		expect(prompt).toHaveBeenCalledTimes(2);
		expect(prompt.mock.calls[1]?.[1]).toMatchObject({ images: [image] });
	});
	it("handlers 幂等：同一运行时只造一个适配器", () => {
		const { runtime } = makeRuntime();
		expect(runtime.handlers()).toBe(runtime.handlers());
	});

	it("未实现的成员调用即抛，不会静默什么都不做", () => {
		const { runtime } = makeRuntime();
		const cs = runtime.handlers();
		expect(() => cs.refreshSessions()).toThrow(CoreEngineNotReadyError);
	});

	it("没接 session registry 时 prompt 不抛：只上报错误", async () => {
		const errors: unknown[] = [];
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 0, piConfigured: false, piAgentInstalled: false }),
			clock,
			transport: transport.port,
			onTurnError: (_id, err) => void errors.push(err),
		});
		runtime.handlers().prompt("hi");
		// prompt 现在要先过「斜杠命令」与「附件」两道闸（都是 async）：等那条链走完再断言。
		await new Promise((r) => setTimeout(r, 0));
		expect(errors).toHaveLength(1);
	});

	it("flushSnapshot 经出帧闸门，dispose 之后不再发帧", () => {
		const { runtime, transport, build } = makeRuntime();
		const cs = runtime.handlers();
		cs.flushSnapshot(true);
		expect(build.product).toHaveBeenCalledTimes(1);
		expect(transport.sent).toHaveLength(1);
		runtime.dispose();
		cs.flushSnapshot(true);
		expect(build.product).toHaveBeenCalledTimes(1);
		expect(transport.sent).toHaveLength(1);
	});

	it("dispose 把在册对话全部推到终态，并清空活动对话", () => {
		const { runtime } = makeRuntime();
		const running = runtime.createConversation({ id: "r", kind: "user", createdAt: 1 });
		const idle = runtime.createConversation({ id: "i", kind: "user", createdAt: 2 });
		running.beginTurn(10);
		runtime.dispose();
		expect(running.phase).toBe("retired");
		expect(idle.phase).toBe("retired");
		expect(runtime.activeConversationId()).toBeUndefined();
		expect(runtime.streamingCount()).toBe(0);
	});

	it("dispose 幂等", () => {
		const { runtime } = makeRuntime();
		runtime.createConversation({ id: "c", kind: "user", createdAt: 1 });
		expect(() => {
			runtime.dispose();
			runtime.dispose();
		}).not.toThrow();
	});

	it("子代理对话可以带 parentId，cwd 可覆盖", () => {
		const { runtime } = makeRuntime();
		runtime.createConversation({ id: "parent", kind: "user", createdAt: 1 });
		const sub = runtime.createConversation({
			id: "sub",
			kind: "subagent",
			createdAt: 2,
			parentId: "parent",
			cwd: "/work/branch",
		});
		expect(sub.meta.parentId).toBe("parent");
		expect(sub.meta.cwd).toBe("/work/branch");
	});
});

describe("app · 默认快照帧", () => {
	function bareRuntime() {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			workspaceRoots: ["/work"],
			env: () => ({ settingsVersion: 7, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: transport.port,
		});
		return { runtime, transport, clock };
	}

	it("空对话也能出协议合法的 snapshot 帧", () => {
		const { runtime, transport } = bareRuntime();
		const conv = runtime.createConversation({ id: "c1", kind: "user", createdAt: 1 });
		runtime.handlers().flushSnapshot(true);
		expect(transport.sent).toHaveLength(1);
		const frame = transport.sent[0] as unknown as { type: string; state: Record<string, unknown> };
		expect(frame.type).toBe("snapshot");
		expect(frame.state.clientId).toBe("c1");
		expect(frame.state.cwd).toBe("/work");
		expect(frame.state.conversationId).toBe(conv.id);
		expect(frame.state.sessionId).toBe(conv.id);
		expect(frame.state.messages).toEqual([]);
		expect(frame.state.isStreaming).toBe(false);
		expect(frame.state.version).toBe(7);
		expect(frame.state.piConfigured).toBe(true);
		expect(frame.state.queue).toEqual({
			steering: [],
			followUp: [],
			entries: { steering: [], followUp: [] },
		});
	});

	it("没有活动对话时给空字段而不是省字段", () => {
		const { runtime, transport } = bareRuntime();
		runtime.handlers().flushSnapshot(true);
		const frame = transport.sent[0] as unknown as { state: Record<string, unknown> };
		expect(frame.state.conversationId).toBe("");
		expect(frame.state.sessionId).toBe("");
		expect(frame.state.messages).toEqual([]);
	});

	it("视图注入后帧带上消息与排队的字符串副本", () => {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: true }),
			clock,
			transport: transport.port,
			viewOf: (conv) => ({
				conversationId: conv.id,
				sessionId: "s1",
				messages: [{ id: "m1", role: "user", content: [] }],
				streamingMessage: null,
				isStreaming: true,
				model: { id: "m", name: "M", provider: "p", vision: false },
				thinkingLevel: "high",
				availableThinkingLevels: ["off", "high"],
				tools: ["read", "bash"],
				steering: ["排队一"],
				followUp: [],
			}),
		});
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1 });
		runtime.handlers().flushSnapshot(true);
		const frame = transport.sent[0] as unknown as { state: Record<string, unknown> };
		expect(frame.state.sessionId).toBe("s1");
		expect((frame.state.messages as unknown[]).length).toBe(1);
		expect(frame.state.isStreaming).toBe(true);
		expect(frame.state.thinkingLevel).toBe("high");
		expect(frame.state.tools).toEqual(["read", "bash"]);
		expect(frame.state.queue).toMatchObject({ steering: ["排队一"], followUp: [] });
	});
});

describe("app · 连接期帧", () => {
	function withFrames() {
		const clock = fakeClock();
		const transport = fakeTransport();
		const calls: string[] = [];
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: true }),
			clock,
			transport: transport.port,
		});
		runtime.attachFrames({
			pushSettings: () => void calls.push("settings"),
			refreshSessions: async () => void calls.push("sessions"),
			pushProjects: async () => void calls.push("projects"),
			listModels: () => void calls.push("models"),
			pushDefaultModel: () => void calls.push("defaultModel"),
		});
		return { runtime, calls, transport };
	}

	it("四个连接期 handler 都转发给装配好的帧", async () => {
		const { runtime, calls } = withFrames();
		const cs = runtime.handlers();
		cs.pushSettings();
		cs.pushProjects();
		cs.listModels();
		await cs.refreshSessions();
		expect(calls).toEqual(["settings", "projects", "models", "sessions"]);
	});

	it("没装配帧时这四个 handler 明确报未就绪", () => {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: true }),
			clock,
			transport: transport.port,
		});
		const cs = runtime.handlers();
		expect(() => cs.pushSettings()).toThrow(CoreEngineNotReadyError);
		expect(() => cs.listModels()).toThrow(CoreEngineNotReadyError);
	});

	it("会话文件路径喂进 history 根，续扫状态复用同一份", () => {
		const { runtime } = withFrames();
		runtime.noteSessionFile("/agent/sessions/--c--/s1.jsonl");
		expect(runtime.historyRoot()).toBe("/agent/sessions/--c--");
		expect(runtime.historyState()).toBe(runtime.historyState());
	});
});

describe("app · 会话管理 handler", () => {
	function adminRuntime() {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: true }),
			clock,
			transport: transport.port,
			isAllowedPath: () => false,
		});
		return { runtime, transport };
	}

	it("renameConversation 改标题并触碰活跃时间", async () => {
		const { runtime } = adminRuntime();
		const conv = runtime.createConversation({ id: "c1", kind: "user", createdAt: 1 });
		await runtime.handlers().renameConversation("c1", "  新标题 ");
		expect(conv.meta.title).toBe("新标题");
		expect(conv.meta.lastActiveAt).toBe(1000);
	});

	it("renameConversation 对未知对话不抛", async () => {
		const { runtime } = adminRuntime();
		await expect(runtime.handlers().renameConversation("nope", "x")).resolves.toBeUndefined();
	});

	it("dismissConversation 退役并从注册表摘除，幂等", async () => {
		const { runtime } = adminRuntime();
		// 移出的是**非当前**对话（老 `shownInRunningList` 口径：当前空白对话不移出，它已经是“新对话”）。
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1 });
		runtime.createConversation({ id: "c2", kind: "user", createdAt: 1 });
		const cs = runtime.handlers();
		await cs.dismissConversation("c1");
		expect(runtime.registry.has("c1")).toBe(false);
		await expect(cs.dismissConversation("c1")).resolves.toBeUndefined();
	});

	it("dismissConversation 移出当前对话先腾位：活动指针落到接替者，旧的那条仍被摘除", async () => {
		const { runtime } = adminRuntime();
		// 带会话文件 = 已经开过（不是空白对话），`newChat` 不会复用它，腾位才能真的换指针。
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1, sessionFile: "/agent/sessions/x.jsonl" });
		await runtime.handlers().dismissConversation("c1");
		expect(runtime.registry.has("c1")).toBe(false);
		expect(runtime.registry.activeId()).not.toBe("c1");
		expect(runtime.registry.activeId()).not.toBe("");
	});

	it("dismissConversation 挑继任者先认「已在运行列表」（老 vacateActive 读 conv.listed），不是另开空白对话", async () => {
		const { runtime } = adminRuntime();
		// c1 是当前对话；c2 没进过运行列表（既没在跑也没有消息），c3 明确列入过。
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1, sessionFile: "/agent/sessions/x.jsonl" });
		runtime.createConversation({ id: "c2", kind: "user", createdAt: 1 });
		runtime.createConversation({ id: "c3", kind: "user", createdAt: 1 });
		runtime.surface().conversations().markListed("c3");
		await runtime.handlers().dismissConversation("c1");
		expect(runtime.registry.activeId()).toBe("c3");
		expect(runtime.registry.has("c1")).toBe(false);
	});

	it("deleteSession 在路径不被允许时不动注册表", async () => {
		const { runtime } = adminRuntime();
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1, sessionFile: "/agent/sessions/x.jsonl" });
		await runtime.handlers().deleteSession("/agent/sessions/x.jsonl");
		expect(runtime.registry.has("c1")).toBe(true);
		expect(runtime.registry.bySessionFile("/agent/sessions/x.jsonl")?.id).toBe("c1");
	});
});

describe("app · 前端回包 handler", () => {
	it("审批 / 问卷回包转给注入的回调，缺省返回 false 而不是抛", async () => {
		const calls: string[] = [];
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: transport.port,
			resolveToolApproval: (id) => {
				calls.push(`approval:${id}`);
				return true;
			},
			resolveQuestion: (id) => {
				calls.push(`question:${id}`);
				return true;
			},
			answerQuestion: async (id) => {
				calls.push(`answer:${id}`);
			},
		});
		const cs = runtime.handlers();
		expect(cs.resolveToolApproval?.("a1", "approve")).toBe(true);
		expect(cs.resolveQuestion?.("q1", [])).toBe(true);
		await cs.answerQuestion?.("q2", []);
		expect(calls).toEqual(["approval:a1", "question:q1", "answer:q2"]);

		const bare = new ClientRuntime({
			clientId: "c2",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: false, piAgentInstalled: false }),
			clock,
			transport: transport.port,
		}).handlers();
		expect(bare.resolveToolApproval?.("x", "deny")).toBe(false);
		expect(bare.resolveQuestion?.("x", [])).toBe(false);
	});
});

describe("app · 三个连接期零碎 handler", () => {
	it("respondWithSnapshot：没报 since 就强制全量，报了 since 走闸门", () => {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: transport.port,
		});
		const cs = runtime.handlers();
		cs.respondWithSnapshot?.(transport.port.send);
		expect(transport.sent.filter((m) => m.type === "snapshot").length).toBe(1);
	});

	it("getLang / emitNotice 有缺省值，不发未定义", () => {
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "c1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: false }),
			clock,
			transport: transport.port,
			getLang: () => "en",
		});
		const cs = runtime.handlers();
		expect(cs.getLang()).toBe("en");
		cs.emitNotice("warning", "hello", "hello-en");
		const notice = transport.sent.find((m) => m.type === "notice") as { text: string; textEn?: string } | undefined;
		expect(notice?.text).toBe("hello");
		expect(notice?.textEn).toBe("hello-en");
	});
});

describe("app · 斜杠命令（D）：命中就不进模型", () => {
	function slashRuntime(handled: boolean) {
		const exec = vi.fn(async () => handled);
		const feedTurn = vi.fn(async () => {});
		const { runtime, transport } = makeRuntime({ slashCommands: () => ({ push: () => {}, exec }) });
		// 喂轮出口只许走 `TurnRunner`：这里直接盯「有没有真的喂进去」。
		runtime.feedTurn = feedTurn;
		return { runtime, transport, exec, feedTurn };
	}

	it("命令命中：出帧口 flushed，文本不进模型", async () => {
		const { runtime, transport, exec, feedTurn } = slashRuntime(true);
		await runtime.handlers().prompt("/cwd /work");
		expect(exec).toHaveBeenCalledTimes(1);
		// 命令解析与语义都在宿主端口：内核把原文和动作一起递过去。
		const [text, actions] = exec.mock.calls[0] as unknown as [string, { clientId: string }];
		expect(text).toBe("/cwd /work");
		expect(actions.clientId).toBe("client-1");
		expect(feedTurn).not.toHaveBeenCalled();
	});

	it("不是命令：原样喂给模型", async () => {
		const { runtime, exec, feedTurn } = slashRuntime(false);
		await runtime.handlers().prompt("你好");
		expect(exec).toHaveBeenCalledTimes(1);
		expect(feedTurn).toHaveBeenCalledWith(
			{ text: "你好", visibleText: "你好", images: [], queuedImages: [], attachments: [] },
			undefined,
		);
	});

	it("端口没接：文本照常喂给模型（不静默吞消息）", async () => {
		const { runtime } = makeRuntime();
		const feedTurn = vi.fn(async () => {});
		runtime.feedTurn = feedTurn;
		await runtime.handlers().prompt("/help");
		expect(feedTurn).toHaveBeenCalledWith(
			{ text: "/help", visibleText: "/help", images: [], queuedImages: [], attachments: [] },
			undefined,
		);
	});

	it("feedTurn 刚受理消息时立即自动改名并推 conversations 帧（不等 ensure 完成）", async () => {
		let releaseEnsure!: () => void;
		const ensureGate = new Promise<void>((resolve) => {
			releaseEnsure = resolve;
		});
		const clock = fakeClock();
		const transport = fakeTransport();
		const runtime = new ClientRuntime({
			clientId: "client-1",
			cwd: "/work",
			env: () => ({ settingsVersion: 1, piConfigured: true, piAgentInstalled: true }),
			clock,
			transport: transport.port,
			sessions: {
				ensure: async () => {
					await ensureGate;
					return {
						sessionId: "s1",
						session: {
							messages: [],
							isStreaming: false,
							prompt: async () => {},
							steer: async () => {},
							followUp: async () => {},
							abort: async () => {},
						},
					};
				},
				get: () => undefined,
				close: () => {},
				closeAll: () => {},
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
			} as any,
		});
		runtime.createConversation({ id: "c1", kind: "user", title: "新对话", createdAt: 1 });
		const pending = runtime.feedTurn("你好，测试自动改名");
		const convFrames = transport.sent.filter((m) => m.type === "conversations") as Array<{
			conversations: Array<{ id: string; title: string }>;
		}>;
		expect(convFrames.length).toBeGreaterThanOrEqual(1);
		expect(convFrames.at(-1)?.conversations[0]).toMatchObject({ id: "c1", title: "你好，测试自动改名" });
		releaseEnsure();
		await pending;
	});
});

describe("app · 结构化旁述（noteConversation 带 structured）", () => {
	/** 只要有一个能接 custom 消息的会话就够：这里不跑真 SDK。 */
	function runtimeWithSession(session: Record<string, unknown>) {
		const { runtime } = makeRuntime({
			sessions: {
				ensure: async () => ({ sessionId: "s1", session }),
				get: () => undefined,
				close: () => {},
				closeAll: () => {},
			} as never,
		});
		runtime.createConversation({ id: "c1", kind: "user", title: "对话", createdAt: 1 });
		return runtime;
	}

	it("把 custom 消息 + details 落进会话，且不触发新一轮", async () => {
		const sendCustomMessage = vi.fn(async () => {});
		const prompt = vi.fn(async () => {});
		const runtime = runtimeWithSession({ sendCustomMessage, prompt, steer: vi.fn(async () => {}) });

		await runtime.noteConversation("c1", "job a1 completed", {
			customType: "background-task-notification",
			details: { job: { id: "a1", status: "completed" } },
		});

		expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		const [message, options] = sendCustomMessage.mock.calls[0] as unknown as [Record<string, unknown>, unknown];
		expect(message).toMatchObject({
			customType: "background-task-notification",
			display: true,
			content: [{ type: "text", text: "job a1 completed" }],
			details: { job: { id: "a1", status: "completed" } },
		});
		// 旁述不是一轮：不触发新回合（否则任务结束就白烧一轮 token）。
		expect(options).toEqual({ triggerTurn: false });
		expect(prompt).not.toHaveBeenCalled();
	});

	it("对话不存在 / 不收回合 → 如实报错（调用方自己决定回退）", async () => {
		const runtime = runtimeWithSession({ sendCustomMessage: vi.fn(async () => {}) });
		await expect(runtime.noteConversation("missing", "t", { customType: "x" })).rejects.toThrow(/no longer available/);
	});

	it("引擎不支持结构化旁述 → 抛错，不假装成功", async () => {
		const runtime = runtimeWithSession({ prompt: vi.fn(async () => {}) });
		await expect(runtime.noteConversation("c1", "t", { customType: "x" })).rejects.toThrow(
			/cannot append custom messages/,
		);
	});

	it("triggerTurn: true 且对话空闲时：走 TurnRunner 管理回合相位并以 triggerTurn: true 发送", async () => {
		let phaseDuringCall: string | undefined;
		const runtime = runtimeWithSession({
			sendCustomMessage: vi.fn(async () => {
				phaseDuringCall = runtime.registry.get("c1")?.phase;
			}),
		});

		await runtime.noteConversation("c1", "job a1 completed", {
			customType: "background-task-notification",
			details: { job: { id: "a1", status: "completed" } },
			triggerTurn: true,
		});

		expect(phaseDuringCall).toBe("running");
		expect(runtime.registry.get("c1")?.phase).toBe("idle");
	});

	it("triggerTurn: true 且对话正在运行时：直接走 sendCustomMessage(triggerTurn: true) 插队", async () => {
		const sendCustomMessage = vi.fn(async (_msg: unknown, _opts?: unknown) => {});
		const runtime = runtimeWithSession({ sendCustomMessage });
		runtime.registry.get("c1")?.beginTurn(10);

		await runtime.noteConversation("c1", "job a1 completed", {
			customType: "background-task-notification",
			details: { job: { id: "a1", status: "completed" } },
			triggerTurn: true,
		});

		expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		expect(sendCustomMessage.mock.calls[0]?.[1]).toEqual({ triggerTurn: true });
		expect(runtime.registry.get("c1")?.phase).toBe("running");
	});

	it("triggerTurn: true 且压缩门关闭时：降级为 triggerTurn: false 落盘不报错", async () => {
		const sendCustomMessage = vi.fn(async (_msg: unknown, _opts?: unknown) => {});
		const runtime = runtimeWithSession({ sendCustomMessage });
		const conv = runtime.registry.get("c1")!;
		conv.setCompaction({ reason: "auto", startedAt: 10, phase: "running" });

		await runtime.noteConversation("c1", "job a1 completed", {
			customType: "background-task-notification",
			details: { job: { id: "a1", status: "completed" } },
			triggerTurn: true,
		});

		expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		expect(sendCustomMessage.mock.calls[0]?.[1]).toEqual({ triggerTurn: false });
	});
});

describe("app · ClientRuntime × 宿主桌面部（issue #1130：推帧不销毁扩展写的 UI）", () => {
	it("切会话 / 摘出注册表 / 反复推帧都不删条目；只有会话关闭事件（releaseConversation）才收", () => {
		const frames: ServerMessage[] = [];
		const holder: { runtime?: ClientRuntime } = {};
		// 真宿主实现（不是假体）：这条回归要证明的是「内核的推帧不会把宿主那份唯一副本删掉」。
		const webUi = new WebUIContext((msg) => frames.push(msg), {
			activeConversationId: () => holder.runtime?.activeConversationId() ?? null,
		});
		const lastStatuses = () => frames.filter((m) => m.type === "statuses").at(-1);
		const { runtime } = makeRuntime({
			uiBridge: () =>
				({
					...fakeUiBridgePort({ dialogs: webUi.dialogs, overlays: webUi.overlays }),
					refresh: () => webUi.refresh(),
					releaseConversation: (id: string) => webUi.releaseConversation(id),
				}) as never,
		});
		holder.runtime = runtime;

		runtime.createConversation({ id: "a", kind: "user", createdAt: 1 });
		webUi.forConversation("a").setStatus("my-ext", "ready");
		expect(lastStatuses()).toEqual({ type: "statuses", statuses: [{ key: "my-ext", text: "ready" }] });
		expect(webUi.entryCount("a")).toBe(1);

		// 切到 b：这一屏清空（#952 的契约），但 a 的条目还在
		runtime.createConversation({ id: "b", kind: "user", createdAt: 2 });
		runtime.pushConversations();
		expect(lastStatuses()).toEqual({ type: "statuses", statuses: [] });
		expect(webUi.entryCount("a")).toBe(1);

		// 摘出注册表（过户离开 / 注册表换代的那个瞬间），会话本身没关：
		// 旧实现正是在这里按「不在注册表里」把条目永久删掉；新契约一条都不许少。
		runtime.registry.remove("a");
		runtime.pushConversations();
		runtime.pushConversations();
		expect(webUi.entryCount("a")).toBe(1);

		// 内核 onClosed → 端口 release：条目到此为止
		webUi.releaseConversation("a");
		expect(webUi.entryCount("a")).toBe(0);
	});

	it("dispose 收口每客户端一份的 UI 桥（同 clientId 再连不会复用指向死运行时的上下文）", () => {
		const webUi = new WebUIContext(() => {});
		const portDispose = vi.fn(() => webUi.dispose());
		const { runtime } = makeRuntime({
			uiBridge: () =>
				({
					...fakeUiBridgePort({ dialogs: webUi.dialogs, overlays: webUi.overlays }),
					dispose: portDispose,
				}) as never,
		});
		runtime.createConversation({ id: "c1", kind: "user", createdAt: 1 });
		webUi.forConversation("c1").setStatus("my-ext", "ready");
		expect(webUi.entryCount("c1")).toBe(1);

		runtime.dispose();
		expect(portDispose).toHaveBeenCalledTimes(1);
		expect(webUi.entryCount("c1")).toBe(0);

		// dispose 幂等：端口只收口一次
		runtime.dispose();
		expect(portDispose).toHaveBeenCalledTimes(1);
	});
});
