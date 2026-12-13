/**
 * 会话路由头的回归守卫：`x-opencode-session` 缺了会直接 400（`MissingSessionID`）。
 *
 * 两层都要守：
 * 1. 引擎把**会话 id** 透传给传输层（主回合与压缩摘要同值——同一对话不能每次换路由）；
 * 2. `PiAiTransport` 把它交给 pi-ai 的 stream options（pi-ai 只在给了 `sessionId` 时补 provider 头）。
 *
 * 背景：pi 自己的会话一直带着这个 id，keel 以前没传，于是同一个模型在 keel 里 400、在 pi 里正常。
 */
import { describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	AgentSession,
	DefaultCompactor,
	PiAiTransport,
	PluginHost,
	createLocalBackendPlugin,
	createPromptComposerPlugin,
	createToolRegistryPlugin,
	type ModelTransport,
	type StreamTurnRequest,
} from "../../keel-engine/src/index.js";

describe("keel session routing", () => {
	it("passes the session id from the agent session to the transport (turn + compaction)", async () => {
		const seen: Array<string | undefined> = [];
		const inner: ModelTransport = {
			async *stream(req: StreamTurnRequest) {
				seen.push(req.sessionId);
				yield {
					type: "done",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						stopReason: "stop",
						timestamp: Date.now(),
					},
				};
			},
			validateToolArgs: (
				_schema: Parameters<ModelTransport["validateToolArgs"]>[0],
				_callId: string,
				args: Record<string, unknown>,
			) => args,
			isContextOverflow: () => false,
			getModelInfo: () => ({ provider: "fake", id: "m", contextWindow: 1000 }),
		} as unknown as ModelTransport;

		const host = new PluginHost([
			{
				id: "capture-transport",
				provides: ["transport"],
				apply: (ctx) => ctx.provide("transport", inner),
			},
			createToolRegistryPlugin(),
			createPromptComposerPlugin("You are keel."),
			createLocalBackendPlugin(process.cwd(), { pathGuard: () => true }),
		]);
		await host.start();

		const session = new AgentSession({
			id: "sess-routing-1",
			cwd: process.cwd(),
			host,
			model: { provider: "fake", id: "m" },
		});
		await session.submit("hello");
		expect(seen).toEqual(["sess-routing-1"]);

		await session.dispose();
		// 压缩摘要也走同一个会话 id：provider 的会话路由不能因为换请求类型而变。
		const compactor = new DefaultCompactor();
		await compactor.compact({
			messages: Array.from({ length: 8 }, (_, i) => ({
				role: "user" as const,
				content: `message ${i} ${"x".repeat(200)}`,
				timestamp: Date.now(),
			})),
			model: { provider: "fake", id: "m" },
			transport: inner,
			signal: new AbortController().signal,
			sessionId: "sess-routing-1",
		});
		expect(seen.length).toBe(2);
		expect(new Set(seen)).toEqual(new Set(["sess-routing-1"]));

		await host.dispose();
		await host.dispose();
	});

	it("forwards the session id into pi-ai stream options (where x-opencode-session comes from)", async () => {
		const faux = fauxProvider({ provider: "faux-routing", models: [{ id: "m1", name: "Faux Routing" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("routed reply")]);

		const captured: Array<{ sessionId?: string }> = [];
		const streamSimple = models.streamSimple.bind(models);
		vi.spyOn(models, "streamSimple").mockImplementation(((model, context, options) => {
			captured.push({ ...(options?.sessionId ? { sessionId: options.sessionId } : {}) });
			return streamSimple(model, context, options);
		}) as typeof models.streamSimple);

		const transport = new PiAiTransport({ models });
		for await (const _chunk of transport.stream({
			model: { provider: "faux-routing", id: "m1" },
			systemPrompt: "sys",
			messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			tools: [],
			signal: new AbortController().signal,
			sessionId: "sess-routing-2",
		})) {
			// 只关心 options 透传。
		}

		expect(captured).toEqual([{ sessionId: "sess-routing-2" }]);
	});
});
