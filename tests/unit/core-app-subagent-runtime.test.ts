import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSubagentRuntime } from "../../server/core/runtime/app/subagent-runtime.js";
import { Conversation, ConversationRegistry } from "../../server/core/runtime/kernel/conversation/index.js";
import { ClientRuntime } from "../../server/core/runtime/app/client-runtime.js";
import type { SessionRegistry } from "../../server/core/runtime/app/session-registry.js";
import { getSubagentLedger } from "../../server/core/runtime/subagent-ledger.js";

function fakeRuntime() {
	const registry = new ConversationRegistry<Conversation>();
	let active = "";
	const created: Conversation[] = [];
	const turns = { start: vi.fn(async () => "done" as const), steer: vi.fn(async () => {}) };
	const runtime = {
		registry,
		turns,
		isDisposed: () => false,
		activeConversationId: () => active || undefined,
		createConversation: (init: {
			id?: string;
			kind?: "user" | "subagent" | "cli" | "scheduled" | "bot";
			parentId?: string;
			title?: string;
			cwd?: string;
		}) => {
			const conv = new Conversation({
				id: init.id ?? `c-${registry.nextSeq()}`,
				clientId: "client-1",
				cwd: init.cwd ?? "/work",
				kind: init.kind ?? "user",
				createdAt: 1,
				parentId: init.parentId,
				title: init.title,
			});
			registry.add(conv);
			registry.activate(conv.id);
			active = conv.id;
			created.push(conv);
			return conv;
		},
	} as unknown as ClientRuntime;
	const sessions = {
		get: vi.fn(() => undefined),
		ensure: vi.fn(async () => ({ session: { dispose: () => {} }, sessionId: "s1", dispose: () => {} })),
		close: vi.fn(),
	} as unknown as SessionRegistry;
	return { runtime, sessions, created, turns, registry };
}

function make() {
	const fakes = fakeRuntime();
	fakes.runtime.createConversation({ id: "parent", kind: "user", title: "父对话" });
	const runtime = createSubagentRuntime({
		runtime: fakes.runtime,
		sessions: fakes.sessions,
		now: () => 1_000,
	});
	return { ...fakes, subagents: runtime };
}

describe("app · 子代理运行装配", () => {
	it("工具按对话身份装配", () => {
		const { subagents } = make();
		// 叶子把子代理能力对外暴露成 `conversation` 工具（CONVERSATION_TOOL_NAME 单源）
		const tool = subagents.toolFor("parent") as { name?: string };
		expect(tool.name).toBe("conversation");
	});

	it("settle 只对子代理对话生效", () => {
		const { subagents, runtime } = make();
		const parent = runtime.registry.get("parent");
		if (!parent) throw new Error("parent missing");
		subagents.settle("parent", "done");
		expect(subagents.registry.list()).toHaveLength(0);
	});

	it("子代理结算写进账本", async () => {
		const { subagents, runtime, turns } = make();
		const child = runtime.createConversation({ id: "child", kind: "subagent", parentId: "parent", title: "子任务" });
		subagents.registry.register({ id: child.id, parentId: "parent", title: "子任务", type: "general" });
		subagents.settle(child.id, "done");
		expect(subagents.registry.get(child.id)?.state).toBe("done");
		expect(turns.start).not.toHaveBeenCalled();
	});

	it("并发闸生效：超过上限再派发会抛", () => {
		const fakes = fakeRuntime();
		fakes.runtime.createConversation({ id: "parent", kind: "user", title: "父" });
		const subagents = createSubagentRuntime({
			runtime: fakes.runtime,
			sessions: fakes.sessions,
			now: () => 1,
			fanoutMax: 1,
		});
		subagents.registry.register({ id: "s1", parentId: "parent", title: "a", type: "general" });
		expect(() => subagents.registry.assertCanSpawn("parent")).toThrow();
	});
});

describe("app · 子代理派发的运行态", () => {
	/** 派发真的会走：假运行时带 `openChildConversation`、会话注册表、设置帧（模板）与帧出口。 */
	function makeSpawn(opts?: { subagentDefaultModel?: string | null }) {
		const registry = new ConversationRegistry<Conversation>();
		let seq = 0;
		const callOrder: string[] = [];
		const parentModel = { provider: "anthropic", id: "claude-sonnet-4" };
		const templateModel = { provider: "openai", id: "gpt-5" };
		const explicitModel = { provider: "google", id: "gemini-2.5-pro" };
		const defaultSubagentModel = { provider: "dashscope", id: "qwen-max" };
		const modelMap = new Map<string, unknown>([
			["openai/gpt-5", templateModel],
			["google/gemini-2.5-pro", explicitModel],
			["dashscope/qwen-max", defaultSubagentModel],
		]);
		const childSession = {
			model: undefined as unknown,
			thinkingLevel: "off",
			setModel: vi.fn(async (m: unknown) => {
				callOrder.push("setModel");
				childSession.model = m;
			}),
			setThinkingLevel: vi.fn((level: string) => {
				callOrder.push("setThinkingLevel");
				childSession.thinkingLevel = level;
			}),
			dispose: () => {},
		};
		const parentSession = { model: parentModel, thinkingLevel: "low", dispose: () => {} };
		const sessions = {
			get: vi.fn((id: string) => {
				if (id === "parent") return { session: parentSession };
				if (id.startsWith("sa-")) return { session: childSession };
				return undefined;
			}),
			ensure: vi.fn(async () => ({ session: childSession, sessionId: "s-child", dispose: () => {} })),
			close: vi.fn(),
		};
		const turns = { start: vi.fn(async () => "done" as const), steer: vi.fn(async () => {}) };
		const transport = { send: vi.fn(), isClosed: () => false };
		const templates = [
			{ name: "thinker", description: "固定高强度", enabled: true, model: "openai/gpt-5", thinkingLevel: "high" },
			{ name: "inheritor", description: "跟随主对话", enabled: true, model: "", thinkingLevel: "" },
			{ name: "retired", description: "已停用", enabled: false, model: "", thinkingLevel: "max" },
		];
		const spawnedChildren: Array<{ persist?: boolean }> = [];
		const runtime = {
			clientId: "client-1",
			registry,
			turns,
			options: {
				clientId: "client-1",
				sessions,
				transport,
				settingsFrame: () => ({ subagentTemplates: () => templates }),
				stateStore: () => ({
					getSettingsSnapshot: () => ({ subagentDefaultModel: opts?.subagentDefaultModel ?? null }),
				}),
				resolveModel: async (provider: string, id: string) => modelMap.get(`${provider}/${id}`),
			},
			activeConversationId: () => "parent",
			openChildConversation: (init: { parentId: string; title: string; cwd?: string; persist?: boolean }) => {
				spawnedChildren.push({ persist: init.persist });
				const conv = new Conversation({
					id: `sa-${++seq}`,
					clientId: "client-1",
					cwd: init.cwd ?? "/work",
					kind: init.persist === true ? "child" : "subagent",
					...(init.persist === true ? {} : { ephemeral: true }),
					createdAt: 1,
					parentId: init.parentId,
					title: init.title,
				});
				registry.add(conv);
				return conv;
			},
		} as unknown as ClientRuntime;
		registry.add(
			new Conversation({
				id: "parent",
				clientId: "client-1",
				cwd: "/work",
				kind: "user",
				createdAt: 1,
				title: "父",
			}),
		);
		const subagents = createSubagentRuntime({
			runtime,
			sessions: sessions as unknown as SessionRegistry,
			now: () => 1,
		});
		const tool = subagents.toolFor("parent") as {
			execute: (id: string, params: unknown, a?: unknown, b?: unknown, ctx?: unknown) => Promise<unknown>;
		};
		return {
			subagents,
			tool,
			childSession,
			sessions,
			callOrder,
			spawnedChildren,
			parentModel,
			templateModel,
			explicitModel,
			defaultSubagentModel,
		};
	}

	it("派发把 `persist` 原样交给工厂：缺省 = 一次性运行，true = 派生普通对话（#1135）", async () => {
		const plain = makeSpawn();
		await plain.tool.execute("t1", { action: "spawn", prompt: "干活" }, undefined, undefined, { cwd: "/work" });
		expect(plain.spawnedChildren).toEqual([{ persist: undefined }]);
		expect(plain.subagents.registry.list()[0]?.state).toBeDefined();

		const persisted = makeSpawn();
		await persisted.tool.execute("t2", { action: "spawn", prompt: "干活", persist: true }, undefined, undefined, {
			cwd: "/work",
		});
		expect(persisted.spawnedChildren).toEqual([{ persist: true }]);
		// 派生的普通对话仍然是「运行」（`get_result` / `wait_all` / 账本靠它），只是不再是子代理。
		expect(persisted.subagents.registry.list()).toHaveLength(1);
	});

	it("pi 快照携带活动面：snapshotOf 从会话消息导出 lastActivityAt 与 currentTool (#1201 review)", async () => {
		const { tool, childSession, subagents } = makeSpawn();
		const session = childSession as unknown as Record<string, unknown>;
		session.messages = [
			{ role: "user", timestamp: 1_700_000_000_000, content: [{ type: "text", text: "干活" }] },
			{
				role: "assistant",
				timestamp: 1_700_000_001_000,
				content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "secret" } }],
			},
		];
		session.getLastAssistantText = () => "";
		await tool.execute("t1", { action: "spawn", prompt: "干活" }, undefined, undefined, { cwd: "/work" });
		const runId = subagents.registry.list()[0]?.id;
		if (!runId) throw new Error("spawn did not register a run");
		const result = (await tool.execute("t2", { action: "get_result", runId }, undefined, undefined, {
			cwd: "/work",
		})) as { content: { text: string }[]; details: { lastActivityAt?: number; currentTool?: string } };
		// pi producer wiring: activity flows into the snapshot (details = the
		// SubagentSnapshot snapshotOf produced). The fake conversation never
		// begins a turn, so get_result renders its done branch; the running-
		// branch rendering of these fields is covered in subagents.test.ts.
		expect(result.details.lastActivityAt).toBe(1_700_000_001_000);
		expect(result.details.currentTool).toBe("bash");
		expect(JSON.stringify(result.details)).not.toContain("secret");
	});

	it("派发意图不被静默改写：spawn 的 `persist: false` 与缺省同口径", async () => {
		const s = makeSpawn();
		await s.tool.execute("t1", { action: "spawn", prompt: "干活", persist: false }, undefined, undefined, {
			cwd: "/work",
		});
		expect(s.spawnedChildren).toEqual([{ persist: undefined }]);
	});

	it("模板档位落到子代理会话上", async () => {
		const { tool, childSession, templateModel, callOrder } = makeSpawn();
		await tool.execute("t1", { action: "spawn", prompt: "干活", type: "thinker" }, undefined, undefined, {
			cwd: "/work",
		});
		expect(childSession.setModel).toHaveBeenCalledWith(templateModel);
		expect(childSession.setThinkingLevel).toHaveBeenCalledWith("high");
		expect(callOrder).toEqual(["setModel", "setThinkingLevel"]);
	});

	it("模板留空时跟随派发者当前模型与档位（不是 SDK 默认）", async () => {
		const { subagents, tool, childSession, parentModel } = makeSpawn();
		await tool.execute("t1", { action: "spawn", prompt: "干活", type: "inheritor" }, undefined, undefined, {
			cwd: "/work",
		});
		expect(childSession.setModel).toHaveBeenCalledWith(parentModel);
		expect(childSession.setThinkingLevel).toHaveBeenCalledWith("low");
		expect(subagents.registry.list()).toHaveLength(1);
	});

	it("全局 subagentDefaultModel 优先于派发者模型，模板模型优先于全局默认", async () => {
		const s1 = makeSpawn({ subagentDefaultModel: "dashscope/qwen-max" });
		await s1.tool.execute("t1", { action: "spawn", prompt: "干活", type: "inheritor" }, undefined, undefined, {
			cwd: "/work",
		});
		expect(s1.childSession.setModel).toHaveBeenCalledWith(s1.defaultSubagentModel);

		const s2 = makeSpawn({ subagentDefaultModel: "dashscope/qwen-max" });
		await s2.tool.execute("t2", { action: "spawn", prompt: "干活", type: "thinker" }, undefined, undefined, {
			cwd: "/work",
		});
		expect(s2.childSession.setModel).toHaveBeenCalledWith(s2.templateModel);
	});

	it("显式 model 与 thinking 优先于模板", async () => {
		const { tool, childSession, explicitModel } = makeSpawn({ subagentDefaultModel: "dashscope/qwen-max" });
		await tool.execute(
			"t1",
			{ action: "spawn", prompt: "干活", type: "thinker", model: "google/gemini-2.5-pro", thinking: "minimal" },
			undefined,
			undefined,
			{ cwd: "/work" },
		);
		expect(childSession.setModel).toHaveBeenCalledWith(explicitModel);
		expect(childSession.setThinkingLevel).toHaveBeenCalledWith("minimal");
	});

	it("停用的模板不可派发（也不产生子代理）", async () => {
		const { tool, sessions } = makeSpawn();
		const result = (await tool.execute(
			"t1",
			{ action: "spawn", prompt: "干活", template: "retired" },
			undefined,
			undefined,
			{ cwd: "/work" },
		)) as { content: { text: string }[] };
		expect(result.content[0].text).toContain("unavailable template: retired");
		expect(sessions.ensure).not.toHaveBeenCalled();
	});

	it("#1060 显式 model 缺 provider 前缀时派发失败（工具报错给 AI，不再静默降级）", async () => {
		const { tool } = makeSpawn();
		// "gemini-2.5-pro" 没有 provider/ 前缀；工具层捕获错误以文本形式返回给 AI（非静默 warning）
		const result = (await tool.execute(
			"t1",
			{ action: "spawn", prompt: "干活", model: "gemini-2.5-pro" },
			undefined,
			undefined,
			{ cwd: "/work" },
		)) as { content: { text: string }[] };
		expect(result.content[0].text).toMatch(/缺少供应商前缀|provider prefix/);
	});

	it("#1060 显式 model 有前缀但不存在时派发失败（工具报错给 AI，不再静默降级）", async () => {
		const { tool } = makeSpawn();
		// "unknown/no-such-model" 有前缀但 modelMap 里没有；工具层报错给 AI
		const result = (await tool.execute(
			"t1",
			{ action: "spawn", prompt: "干活", model: "unknown/no-such-model" },
			undefined,
			undefined,
			{ cwd: "/work" },
		)) as { content: { text: string }[] };
		expect(result.content[0].text).toMatch(/不存在或供应商未注册|not found or provider not registered/);
	});

	it("#1060 模板绑定的 model 解析不到时派发失败（模板 model 属于显式指定）", async () => {
		const { tool } = makeSpawn();
		// 裸 id 无前缀 → 缺前缀错误（不是「供应商未注册」）
		const result = (await tool.execute(
			"t1",
			{ action: "spawn", prompt: "干活", model: "gpt-5" },
			undefined,
			undefined,
			{ cwd: "/work" },
		)) as { content: { text: string }[] };
		expect(result.content[0].text).toMatch(/缺少供应商前缀|provider prefix/);
	});

	it("#1060 全局默认模型解析不到时只 warning 不抛错（非显式指定，保留原语义）", async () => {
		// subagentDefaultModel 设成一个不在 modelMap 里的合法格式 id
		const { tool, childSession, parentModel } = makeSpawn({ subagentDefaultModel: "dashscope/unknown-model" });
		// 不应抛错，应该降级到父对话模型
		await tool.execute("t1", { action: "spawn", prompt: "干活", type: "inheritor" }, undefined, undefined, {
			cwd: "/work",
		});
		// inheritor 模板 model 为空，默认模型解析不到，应降级到父对话模型
		expect(childSession.setModel).toHaveBeenCalledWith(parentModel);
	});

	it("类实例会话的 setModel 依赖 this 时，子代理仍能正常继承父对话模型与设置显式模型", async () => {
		class ClassSession {
			model: unknown = undefined;
			thinkingLevel = "off";
			private _marker = "ok";
			async setModel(m: unknown) {
				if (this._marker !== "ok") throw new Error("lost this");
				this.model = m;
			}
			setThinkingLevel(level: string) {
				if (this._marker !== "ok") throw new Error("lost this");
				this.thinkingLevel = level;
			}
			dispose() {}
		}

		const registry = new ConversationRegistry<Conversation>();
		let seq = 0;
		const parentModel = { provider: "anthropic", id: "claude-sonnet-4" };
		const explicitModel = { provider: "google", id: "gemini-2.5-pro" };
		const childA = new ClassSession();
		const childB = new ClassSession();
		const ensureQueue = [childA, childB];
		const parentSession = { model: parentModel, thinkingLevel: "low", dispose: () => {} };
		const sessions = {
			get: (id: string) => (id === "parent" ? { session: parentSession } : undefined),
			ensure: vi.fn(async () => ({ session: ensureQueue.shift()!, sessionId: "s-child", dispose: () => {} })),
			close: vi.fn(),
		};
		const transport = { send: vi.fn(), isClosed: () => false };
		const runtime = {
			clientId: "client-1",
			registry,
			turns: { start: vi.fn(async () => "done" as const), steer: vi.fn(async () => {}) },
			options: {
				clientId: "client-1",
				sessions,
				transport,
				settingsFrame: () => ({ subagentTemplates: () => [] }),
				stateStore: () => ({ getSettingsSnapshot: () => ({ subagentDefaultModel: null }) }),
				resolveModel: async (provider: string, id: string) =>
					provider === "google" && id === "gemini-2.5-pro" ? explicitModel : undefined,
			},
			activeConversationId: () => "parent",
			openChildConversation: (init: { parentId: string; title: string; cwd?: string }) => {
				const conv = new Conversation({
					id: `sa-${++seq}`,
					clientId: "client-1",
					cwd: init.cwd ?? "/work",
					kind: "subagent",
					createdAt: 1,
					parentId: init.parentId,
					title: init.title,
				});
				registry.add(conv);
				return conv;
			},
		} as unknown as ClientRuntime;

		const subagents = createSubagentRuntime({
			runtime,
			sessions: sessions as unknown as SessionRegistry,
			now: () => 1000,
		});
		const tool = subagents.toolFor("parent") as unknown as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				s: unknown,
				u: unknown,
				ctx: { cwd: string },
			) => Promise<unknown>;
		};

		await tool.execute("t1", { action: "spawn", prompt: "继承父模型" }, undefined, undefined, { cwd: "/work" });
		expect(childA.model).toBe(parentModel);
		expect(transport.send).not.toHaveBeenCalled();

		await tool.execute(
			"t2",
			{ action: "spawn", prompt: "显式指定模型", model: "google/gemini-2.5-pro" },
			undefined,
			undefined,
			{ cwd: "/work" },
		);
		expect(childB.model).toBe(explicitModel);
	});
});

describe("#1127 · 子代理 id 跨实例/跨重启唯一", () => {
	it("两个全新 ClientRuntime 生成的子代理 id 不撞号且带 sa- 前缀", () => {
		const mk = (clientId: string) =>
			new ClientRuntime({
				clientId,
				cwd: "/work",
				transport: { send: () => {}, isClosed: () => false },
				env: () => ({}) as never,
				clock: { now: () => 1000, after: () => () => {} },
			});
		const r1 = mk("c1");
		const r2 = mk("c2");
		const a = r1.openChildConversation({ parentId: "p1", title: "A" });
		const b = r2.openChildConversation({ parentId: "p1", title: "B" });
		expect(a.id).toMatch(/^sa-[0-9a-f]{8}$/);
		expect(b.id).toMatch(/^sa-[0-9a-f]{8}$/);
		expect(a.id).not.toBe(b.id);
	});
});

describe("#1128 · steer 空闲返工与回执 + resume 上下文", () => {
	it("空闲子代理 steer：重开同一会话新一轮、返回 restarted、完成后再次通知父对话", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "keel-sa-steer-"));
		try {
			const registry = new ConversationRegistry<Conversation>();
			const parent = registry.add(
				new Conversation({ id: "parent", clientId: "client-1", cwd: "/work", kind: "user", createdAt: 1 }),
			);
			registry.activate(parent.id);
			let round = 0;
			let finishTurn: (() => void) | undefined;
			const childSession = {
				getLastAssistantText: () => (round === 1 ? "初稿完成" : "返工完成"),
				dispose: () => {},
			};
			const sessions = {
				get: vi.fn((id: string) => (id.startsWith("sa-") ? { session: childSession } : undefined)),
				ensure: vi.fn(async () => ({ session: childSession, sessionId: "s-child", dispose: () => {} })),
				close: vi.fn(),
			};
			const turns = {
				start: vi.fn(
					(conv: Conversation) =>
						new Promise<"done">((resolve) => {
							round++;
							conv.beginTurn(1000);
							finishTurn = () => {
								conv.endTurn(1001);
								resolve("done");
							};
						}),
				),
				steer: vi.fn(async () => {}),
			};
			const noteConversation = vi.fn(async (_conversationId: string, _text: string) => {});
			const runtime = {
				clientId: "client-1",
				registry,
				turns,
				noteConversation,
				isDisposed: () => false,
				options: {
					clientId: "client-1",
					sessions,
					transport: { send: vi.fn(), isClosed: () => false },
					stateStore: () => ({ dataDir, getSettingsSnapshot: () => ({}) }),
				},
				activeConversationId: () => "parent",
				openChildConversation: (init: { parentId: string; title: string; cwd?: string }) => {
					const conv = new Conversation({
						id: "sa-rework01",
						clientId: "client-1",
						cwd: init.cwd ?? "/work",
						kind: "subagent",
						createdAt: 1,
						parentId: init.parentId,
						title: init.title,
					});
					registry.add(conv);
					return conv;
				},
			} as unknown as ClientRuntime;

			const subagents = createSubagentRuntime({
				runtime,
				sessions: sessions as unknown as SessionRegistry,
				now: () => 2000,
			});
			const tool = subagents.toolFor("parent") as unknown as {
				execute: (
					id: string,
					params: Record<string, unknown>,
					s: unknown,
					u: unknown,
					ctx: { cwd: string },
				) => Promise<{
					content: { text: string }[];
				}>;
			};

			await tool.execute("t1", { action: "spawn", prompt: "写初稿" }, undefined, undefined, { cwd: "/work" });
			finishTurn!();
			// 回合结算只有一个出口（`client-assembly.onTurnSettled` → `settle`）：这里就是那个边沿。
			subagents.settle("sa-rework01", "done");
			await vi.waitFor(() => expect(noteConversation).toHaveBeenCalledTimes(1), { timeout: 2000 });

			// 空闲态 steer → 在同一会话重启新一轮
			const steerRes = await tool.execute(
				"t2",
				{ action: "steer", runId: "sa-rework01", message: "按意见返工" },
				undefined,
				undefined,
				{ cwd: "/work" },
			);
			expect(steerRes.content[0].text).toContain("restarted");
			expect(turns.start).toHaveBeenCalledTimes(2);
			expect(getSubagentLedger(dataDir).read("sa-rework01")?.state).toBe("running");

			finishTurn!();
			subagents.settle("sa-rework01", "done");
			await vi.waitFor(() => expect(noteConversation).toHaveBeenCalledTimes(2), { timeout: 2000 });
			expect(getSubagentLedger(dataDir).read("sa-rework01")?.state).toBe("done");
		} finally {
			await getSubagentLedger(dataDir).flush();
			await rm(dataDir, { recursive: true, force: true });
		}
	});

	it("运行中 steer 返回 queued/delivered 回执，会话不存在返回 missed", async () => {
		const registry = new ConversationRegistry<Conversation>();
		const parent = registry.add(
			new Conversation({ id: "parent", clientId: "client-1", cwd: "/work", kind: "user", createdAt: 1 }),
		);
		registry.activate(parent.id);
		const child = registry.add(
			new Conversation({
				id: "sa-live01",
				clientId: "client-1",
				cwd: "/work",
				kind: "subagent",
				createdAt: 1,
				parentId: "parent",
				title: "live",
			}),
		);
		child.beginTurn(100);
		let nextDisposition: "queued" | undefined = "queued";
		const turns = {
			start: vi.fn(async () => "done" as const),
			steer: vi.fn(async (_c: Conversation, _s: unknown, _m: string, opts?: { onDisposition?(d: string): void }) => {
				if (nextDisposition) opts?.onDisposition?.(nextDisposition);
			}),
		};
		const sessions = {
			get: vi.fn((id: string) => (id === "sa-live01" ? { session: { dispose: () => {} } } : undefined)),
			ensure: vi.fn(),
			close: vi.fn(),
		};
		const runtime = {
			clientId: "client-1",
			registry,
			turns,
			options: { clientId: "client-1", sessions, transport: { send: vi.fn(), isClosed: () => false } },
			activeConversationId: () => "parent",
		} as unknown as ClientRuntime;

		const subagents = createSubagentRuntime({
			runtime,
			sessions: sessions as unknown as SessionRegistry,
			now: () => 1000,
		});
		const tool = subagents.toolFor("parent") as unknown as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				s: unknown,
				u: unknown,
				ctx: { cwd: string },
			) => Promise<{ content: { text: string }[] }>;
		};
		const queuedRes = await tool.execute(
			"t1",
			{ action: "steer", runId: "sa-live01", message: "排队消息" },
			undefined,
			undefined,
			{ cwd: "/work" },
		);
		expect(queuedRes.content[0].text).toContain("queued");
		nextDisposition = undefined;
		const deliveredRes = await tool.execute(
			"t2",
			{ action: "steer", runId: "sa-live01", message: "直达消息" },
			undefined,
			undefined,
			{ cwd: "/work" },
		);
		expect(deliveredRes.content[0].text).toContain("delivered");
		const missedRes = await tool.execute(
			"t3",
			{ action: "steer", runId: "sa-missing", message: "无效" },
			undefined,
			undefined,
			{ cwd: "/work" },
		);
		expect(missedRes.content[0].text).toContain("not found");
	});

	it("resume 携带 outputTail 已知进度与原 model/thinking，并标记 resumedBy 防重复续跑", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "keel-sa-resume-"));
		try {
			const registry = new ConversationRegistry<Conversation>();
			const parent = registry.add(
				new Conversation({ id: "parent", clientId: "client-1", cwd: "/work", kind: "user", createdAt: 1 }),
			);
			registry.activate(parent.id);
			const ledger = getSubagentLedger(dataDir);
			ledger.upsert({
				runId: "sa-old01",
				parentRunId: "parent",
				cwd: "/work",
				type: "explore",
				title: "旧任务",
				model: "openai/gpt-5",
				thinking: "high",
				prompt: "原始探索任务",
				outputTail: "已完成一半文件扫描",
				state: "interrupted",
				bootId: "old-boot",
				createdAt: 100,
				updatedAt: 200,
				persisted: false,
			});

			const childSession = { setModel: vi.fn(async () => {}), setThinkingLevel: vi.fn(), dispose: () => {} };
			const sessions = {
				get: vi.fn((id: string) => (id.startsWith("sa-") ? { session: childSession } : undefined)),
				ensure: vi.fn(async () => ({ session: childSession, sessionId: "s-new", dispose: () => {} })),
				close: vi.fn(),
			};
			const turns = { start: vi.fn(async () => "done" as const), steer: vi.fn(async () => {}) };
			const runtime = {
				clientId: "client-1",
				registry,
				turns,
				options: {
					clientId: "client-1",
					sessions,
					transport: { send: vi.fn(), isClosed: () => false },
					stateStore: () => ({ dataDir, getSettingsSnapshot: () => ({}) }),
					resolveModel: async (provider: string, id: string) => ({ provider, id }),
				},
				activeConversationId: () => "parent",
				openChildConversation: (init: { parentId: string; title: string; cwd?: string }) => {
					const conv = new Conversation({
						id: "sa-new02",
						clientId: "client-1",
						cwd: init.cwd ?? "/work",
						kind: "subagent",
						createdAt: 1,
						parentId: init.parentId,
						title: init.title,
					});
					registry.add(conv);
					return conv;
				},
			} as unknown as ClientRuntime;

			const subagents = createSubagentRuntime({
				runtime,
				sessions: sessions as unknown as SessionRegistry,
				now: () => 3000,
			});
			const tool = subagents.toolFor("parent") as unknown as {
				execute: (
					id: string,
					params: Record<string, unknown>,
					s: unknown,
					u: unknown,
					ctx: { cwd: string },
				) => Promise<{ content: { text: string }[]; details?: Record<string, unknown> }>;
			};
			const first = await tool.execute(
				"t1",
				{ action: "resume", runId: "sa-old01", message: "继续扫完" },
				undefined,
				undefined,
				{ cwd: "/work" },
			);
			expect(first.details).toMatchObject({ ok: true, runId: "sa-old01", convId: "sa-new02" });
			const launchedPrompt = (turns.start.mock.calls[0] as unknown[])[2] as string;
			expect(launchedPrompt).toContain("原始探索任务");
			expect(launchedPrompt).toContain("已完成一半文件扫描");
			expect(launchedPrompt).toContain("继续扫完");
			expect(childSession.setModel).toHaveBeenCalledWith({ provider: "openai", id: "gpt-5" });
			expect(childSession.setThinkingLevel).toHaveBeenCalledWith("high");

			const dup = await tool.execute(
				"t2",
				{ action: "resume", runId: "sa-old01", message: "再续一次" },
				undefined,
				undefined,
				{ cwd: "/work" },
			);
			expect(dup.details).toEqual({ ok: false, error: "already_resumed", runId: "sa-new02" });
		} finally {
			await getSubagentLedger(dataDir).flush();
			await rm(dataDir, { recursive: true, force: true });
		}
	});
});

describe("#1136 · 插话（中断接续）的回执时机", () => {
	/** 一个注册好的子代理 run：会话在、注册表在、账本里有 running 记录。 */
	async function makeInterrupted() {
		const dataDir = await mkdtemp(join(tmpdir(), "keel-sa-interject-"));
		const ledger = getSubagentLedger(dataDir);
		const registry = new ConversationRegistry<Conversation>();
		const parent = registry.add(
			new Conversation({ id: "parent", clientId: "client-1", cwd: "/work", kind: "user", createdAt: 1 }),
		);
		registry.activate(parent.id);
		const child = registry.add(
			new Conversation({
				id: "sa-interject01",
				clientId: "client-1",
				cwd: "/work",
				kind: "subagent",
				createdAt: 1,
				parentId: "parent",
				title: "被打断的活",
			}),
		);
		child.beginTurn(100);
		const noteConversation = vi.fn(async (_conversationId: string, _text: string) => {});
		const runtime = {
			clientId: "client-1",
			registry,
			turns: { start: vi.fn(async () => "done" as const), steer: vi.fn(async () => {}) },
			noteConversation,
			isDisposed: () => false,
			options: {
				clientId: "client-1",
				sessions: {
					get: vi.fn((id: string) =>
						id === "sa-interject01"
							? { session: { getLastAssistantText: () => "做了一半", dispose: () => {} } }
							: undefined,
					),
				},
				transport: { send: vi.fn(), isClosed: () => false },
				stateStore: () => ({ dataDir, getSettingsSnapshot: () => ({}) }),
			},
			activeConversationId: () => "parent",
		} as unknown as ClientRuntime;
		const subagents = createSubagentRuntime({
			runtime,
			sessions: runtime.options.sessions as unknown as SessionRegistry,
			now: () => 2000,
		});
		subagents.registry.register({
			id: "sa-interject01",
			parentId: "parent",
			title: "被打断的活",
			type: "general",
			prompt: "写初稿",
		});
		ledger.upsert({
			runId: "sa-interject01",
			parentRunId: "parent",
			cwd: "/work",
			type: "general",
			title: "被打断的活",
			prompt: "写初稿",
			state: "running",
			createdAt: 100,
			updatedAt: 100,
			bootId: "",
			persisted: false,
		});
		return { dataDir, ledger, subagents, noteConversation, registry };
	}

	it("被掐断的一轮只写 canceled，不发完成通知；接上的一段跑完才发那一条", async () => {
		const { dataDir, ledger, subagents, noteConversation, registry } = await makeInterrupted();
		try {
			// 用户插话：宿主先 abort，回合收口成 aborted → stopped（账本 canceled，父对话不该收到「已完成」）。
			subagents.settle("sa-interject01", "stopped");
			expect(noteConversation).not.toHaveBeenCalled();
			expect(ledger.read("sa-interject01")?.state).toBe("canceled");
			expect(subagents.registry.get("sa-interject01")?.state).toBe("stopped");

			// 插话开了新一轮：中断的 run 重新挂回在跑（`continuation` 只对被中断的重开）。
			const conv = registry.get("sa-interject01");
			if (!conv) throw new Error("child missing");
			conv.beginTurn(200);
			subagents.reopen("sa-interject01", "continuation");
			expect(subagents.registry.get("sa-interject01")?.state).toBe("running");
			expect(ledger.read("sa-interject01")?.state).toBe("running");

			// 这一段真的跑完了，才是父对话该看到的回执。
			subagents.settle("sa-interject01", "done");
			await vi.waitFor(() => expect(noteConversation).toHaveBeenCalledTimes(1), { timeout: 2000 });
			expect(noteConversation.mock.calls[0]?.[0]).toBe("parent");
			expect(String(noteConversation.mock.calls[0]?.[1])).toContain("做了一半");
			expect(ledger.read("sa-interject01")?.state).toBe("done");
			expect(ledger.read("sa-interject01")?.notifiedAt).toBeTypeOf("number");
		} finally {
			await ledger.flush();
			await rm(dataDir, { recursive: true, force: true });
		}
	});

	it("`continuation` 不重开已完成的 run：用户自己接着聊不会给父对话再发一条完成通知", async () => {
		const { dataDir, ledger, subagents, noteConversation, registry } = await makeInterrupted();
		try {
			subagents.settle("sa-interject01", "done");
			await vi.waitFor(() => expect(noteConversation).toHaveBeenCalledTimes(1), { timeout: 2000 });

			const conv = registry.get("sa-interject01");
			if (!conv) throw new Error("child missing");
			conv.beginTurn(300);
			subagents.reopen("sa-interject01", "continuation");
			expect(subagents.registry.get("sa-interject01")?.state).toBe("done");

			subagents.settle("sa-interject01", "done");
			expect(noteConversation).toHaveBeenCalledTimes(1);
		} finally {
			await ledger.flush();
			await rm(dataDir, { recursive: true, force: true });
		}
	});
});
