import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	AgentSession,
	MissingToolError,
	PluginHost,
	SessionRetiredError,
	createApprovalPlugin,
	type ExecutionBackend,
	type TurnEvent,
} from "../../keel-engine/src/index.js";
import { testKeelProfile } from "../helpers/keel-test-profile.js";

describe("keel-engine P1+P2 runtime over @earendil-works/pi-ai", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-engine-test-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxSetup() {
		const faux = fauxProvider({ provider: "faux-test", models: [{ id: "m1", name: "Faux M1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, models, modelRef: { provider: "faux-test", id: "m1" } };
	}

	it("runs multi-step tool loop (write -> read -> edit -> bash -> final answer) via pi-ai fauxProvider", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "hello.txt", content: "hello world" }, { id: "c1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "hello.txt", oldText: "world", newText: "keel" }, { id: "c2" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" }, { id: "c3" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo ok-from-shell" }, { id: "c4" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("All done!"),
		]);

		const host = new PluginHost(
			testKeelProfile({
				cwd: workspace,
				baseSoul: "You are Keel test agent.",
				transport: { models },
			}),
		);
		await host.start();

		const session = new AgentSession({
			host,
			cwd: workspace,
			model: modelRef,
			policy: { required: ["read", "write", "edit", "ls", "bash"] },
		});

		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		const result = await session.submit("Create and update hello.txt");
		expect(result.aborted).toBe(false);
		expect(result.steps).toBe(5);
		expect(result.finalMessage?.stopReason).toBe("stop");
		expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hello keel");

		const toolEnds = events.filter((e) => e.type === "tool_exec_end");
		expect(toolEnds.map((e) => e.name)).toEqual(["write", "edit", "read", "bash"]);
		expect(toolEnds[2]!.result.content[0]).toEqual({ type: "text", text: "hello keel" });
		expect(toolEnds[3]!.result.content[0]).toEqual({ type: "text", text: "ok-from-shell" });

		await session.dispose();
		await host.dispose();
	});

	it("fails fast with MissingToolError when policy requires an unregistered tool", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([fauxAssistantMessage("never reached")]);

		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const session = new AgentSession({
			host,
			model: modelRef,
			policy: { required: ["read", "codemode"] },
		});

		await expect(session.submit("hi")).rejects.toBeInstanceOf(MissingToolError);
		await session.dispose();
		await host.dispose();
	});

	it("gates mutating tools through approval middleware while allowing readOnly tools freely", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("ls", {}, { id: "c1" }),
					fauxToolCall("write", { path: "blocked.txt", content: "nope" }, { id: "c2" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Understood, write was denied."),
		]);

		const asked: string[] = [];
		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }), [
			{
				source: "approval-policy",
				insert: [
					createApprovalPlugin({
						decide: (call) => {
							asked.push(call.tool.name);
							return { allow: false, reason: "read-only review" };
						},
					}),
				],
			},
		]);
		await host.start();

		const session = new AgentSession({ host, model: modelRef });
		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		await session.submit("list and write");
		expect(asked).toEqual(["write"]);

		const writeEnd = events.find((e) => e.type === "tool_exec_end" && e.name === "write");
		expect(writeEnd?.type === "tool_exec_end" && writeEnd.result.isError).toBe(true);

		await session.dispose();
		await host.dispose();
	});

	it("replaces exec-backend cleanly via Profile patch without modifying tool plugins", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "remote.txt" }, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Got remote content."),
		]);

		const mockSshBackend: ExecutionBackend = {
			kind: "ssh",
			cwd: "/remote/project",
			async readFile(path) {
				return `ssh-content:${path}`;
			},
			async writeFile() {},
			async listDir() {
				return [];
			},
			async exec() {
				return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
			},
		};

		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }), [
			{
				source: "ssh-workspace",
				replace: {
					"exec-backend": {
						id: "exec-backend",
						provides: ["execBackend"],
						apply(ctx) {
							ctx.provide("execBackend", mockSshBackend);
						},
					},
				},
			},
		]);
		await host.start();

		const session = new AgentSession({ host, model: modelRef });
		const events: TurnEvent[] = [];
		session.subscribe((ev) => events.push(ev));

		await session.submit("read remote.txt");
		const readEnd = events.find((e) => e.type === "tool_exec_end" && e.name === "read");
		expect(readEnd?.type === "tool_exec_end" && readEnd.result.content[0]).toEqual({
			type: "text",
			text: "ssh-content:remote.txt",
		});

		await session.dispose();
		await host.dispose();
	});

	it("enforces single-entry phase gates: compaction queuing and fail-closed after dispose()", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		faux.setResponses([fauxAssistantMessage("after compaction")]);

		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const session = new AgentSession({ host, model: modelRef });

		let releaseCompaction!: () => void;
		const compactionGate = new Promise<void>((r) => {
			releaseCompaction = r;
		});

		const compactPromise = session.compact(async (msgs) => {
			await compactionGate;
			return msgs;
		});
		expect(session.currentPhase).toBe("compacting");

		// Submit while compacting: must queue rather than running concurrently.
		const queuedTurn = session.submit("queued during compact");
		releaseCompaction();

		await compactPromise;
		const res = await queuedTurn;
		expect(res.finalMessage?.content[0]).toEqual({ type: "text", text: "after compaction" });
		expect(session.currentPhase).toBe("idle");

		await session.dispose();
		expect(session.currentPhase).toBe("retired");
		await expect(session.submit("late prompt")).rejects.toBeInstanceOf(SessionRetiredError);

		await host.dispose();
	});

	it("does not silently truncate long multi-step turns (>50 steps) by default, and reports maxStepsReached when explicitly capped", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		const responses = [];
		for (let i = 0; i < 55; i++) {
			responses.push(fauxAssistantMessage([fauxToolCall("ls", {}, { id: `c-${i}` })], { stopReason: "toolUse" }));
		}
		responses.push(fauxAssistantMessage("Finished 56 steps cleanly!"));
		faux.setResponses(responses);

		const host = new PluginHost(testKeelProfile({ cwd: workspace, transport: { models } }));
		await host.start();

		const uncapped = new AgentSession({ host, model: modelRef });
		const res = await uncapped.submit("long task");
		expect(res.steps).toBe(56);
		expect(res.maxStepsReached).toBe(false);
		expect(res.finalMessage?.content[0]).toEqual({ type: "text", text: "Finished 56 steps cleanly!" });
		await uncapped.dispose();

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ls", {}, { id: "cap-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("ls", {}, { id: "cap-2" })], { stopReason: "toolUse" }),
		]);
		const capped = new AgentSession({ host, model: modelRef, maxSteps: 2 });
		const cappedRes = await capped.submit("capped task");
		expect(cappedRes.steps).toBe(2);
		expect(cappedRes.maxStepsReached).toBe(true);
		await capped.dispose();

		await host.dispose();
	});

	it("persists each assistant and tool_result message incrementally before the full turn completes", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		const host = new PluginHost(
			testKeelProfile({
				cwd: workspace,
				baseSoul: "You are Keel test agent.",
				transport: { models },
			}),
		);
		await host.start();

		const appended: string[] = [];
		const transcript = {
			sessionId: "inc-1",
			cwd: workspace,
			init: async () => {},
			getActiveMessages: () => [],
			appendMessage: async (msg: { role: string }) => {
				appended.push(msg.role);
			},
			appendCompaction: async () => {},
			readAll: async () => [],
			release: () => {},
		};

		let session!: AgentSession;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ls", {}, { id: "inc-call-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("ls", {}, { id: "inc-call-2" })], { stopReason: "toolUse" }),
		]);

		session = new AgentSession({ host, model: modelRef, transcript: transcript as any });
		const seenStep1Persisted = new Promise<void>((resolve) => {
			session.subscribe((ev) => {
				if (ev.type === "turn_start" && ev.step === 2) {
					// 第 1 步结束、第 2 步刚起步时，第 1 步的 assistant + tool_result 必须已经写进 transcript
					expect(appended).toEqual(["user", "assistant", "tool_result"]);
					session.abort();
					resolve();
				}
			});
		});

		await session.submit("incremental check");
		await seenStep1Persisted;
		expect(appended.slice(0, 3)).toEqual(["user", "assistant", "tool_result"]);
		await session.dispose();
		await host.dispose();
	});

	it("tracks instant contextTokens (with cache) and cumulative turn usage in SessionMeter across restore, multi-step, and compaction", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		const host = new PluginHost(
			testKeelProfile({
				cwd: workspace,
				baseSoul: "You are Keel test agent.",
				transport: { models },
			}),
		);
		await host.start();

		const session = new AgentSession({
			host,
			model: modelRef,
			initialMessages: [
				{ role: "user", content: "prev question", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "prev answer" }],
					stopReason: "stop",
					timestamp: 2,
					usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 20, totalTokens: 1070, costTotal: 0.01 },
				},
			],
		});

		expect(session.meter.getSnapshot().contextTokens).toBe(1070);
		expect(session.meter.getSnapshot().costUSD).toBeCloseTo(0.01);

		const updates: Array<number | null> = [];
		session.meter.subscribe((s) => updates.push(s.contextTokens));

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ls", {}, { id: "m-call-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await session.submit("run two steps");
		const turnAssistants = session
			.getMessages()
			.slice(2)
			.filter((m): m is Extract<typeof m, { role: "assistant" }> => m.role === "assistant");
		expect(turnAssistants.length).toBe(2);
		const expectedInput = turnAssistants.reduce((acc, m) => acc + (m.usage?.input ?? 0), 0);
		const expectedOutput = turnAssistants.reduce((acc, m) => acc + (m.usage?.output ?? 0), 0);
		const lastU = turnAssistants[1]!.usage!;
		const expectedCtx = lastU.input + lastU.cacheRead + lastU.cacheWrite + lastU.output;

		const turnSummary = session.meter.finishTurn();
		expect(turnSummary).toBeDefined();
		expect(turnSummary?.inputTokens).toBe(expectedInput);
		expect(turnSummary?.outputTokens).toBe(expectedOutput);
		expect(turnSummary?.contextTokens).toBe(expectedCtx);
		expect(updates.length).toBe(2);
		expect(updates[1]).toBe(expectedCtx);

		session.meter.recordCompaction([{ role: "user", content: "summary", timestamp: 3 }], 8192);
		expect(session.meter.getSnapshot().contextTokens).toBeLessThan(expectedCtx);
		expect(session.meter.getSnapshot().contextWindow).toBe(8192);

		await session.dispose();
		await host.dispose();
	});

	it("wires AgentSession and TurnLoop to ctx.fork(), bail (prompt/tool), and waterfall (prompt:compose)", async () => {
		const { faux, models, modelRef } = createFauxSetup();
		const host = new PluginHost(
			testKeelProfile({
				cwd: workspace,
				baseSoul: "You are Keel test agent.",
				transport: { models },
			}),
		);
		await host.start();

		const session = new AgentSession({ host, model: modelRef });
		expect(session.ctx.scopeId).toBe(`session:${session.id}`);
		expect(session.ctx.disposed).toBe(false);

		// 1. waterfall: prompt:compose 与 context:messages 改写提示词与模型输入消息
		let seenSystemPrompt = "";
		let seenMessageCount = 0;
		const baseTransport = host.get("transport");
		const origStream = baseTransport.stream.bind(baseTransport);
		baseTransport.stream = (req) => {
			seenSystemPrompt = req.systemPrompt;
			seenMessageCount = req.messages.length;
			return origStream(req);
		};
		session.ctx.onWaterfall("prompt:compose", (v) => ({
			...v,
			systemPrompt: `${v.systemPrompt}\n[injected-via-waterfall]`,
		}));
		session.ctx.onWaterfall("context:messages", (v) => ({
			...v,
			messages: [{ role: "user", content: "[memory-context]", timestamp: 0 }, ...v.messages],
		}));

		// 2. bail: tool:before_exec 拦截特定工具调用
		session.ctx.onBail("tool:before_exec", ({ toolName }) => {
			if (toolName === "bash") return { allow: false, reason: "bash disabled by bail hook" };
			return undefined;
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo should-not-run" }, { id: "bail-tc" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);

		const res = await session.submit("test hooks");
		expect(seenSystemPrompt).toContain("[injected-via-waterfall]");
		expect(seenMessageCount).toBeGreaterThanOrEqual(4); // memory-context + user + assistant + tool_result
		const toolRes = res.addedMessages.find((m) => m.role === "tool_result");
		expect(toolRes?.role === "tool_result" && toolRes.isError).toBe(true);
		expect(toolRes?.role === "tool_result" && toolRes.content[0]).toEqual({
			type: "text",
			text: "bash disabled by bail hook",
		});

		// 3. bail: turn:before_prompt 拦截用户输入
		session.ctx.onBail("turn:before_prompt", ({ text }) => {
			if (text.includes("forbidden")) return { blocked: true, reason: "blocked by policy" };
			return undefined;
		});
		const blockedRes = await session.submit("forbidden request");
		expect(blockedRes.steps).toBe(0);
		expect(blockedRes.finalMessage?.stopReason).toBe("error");
		expect(blockedRes.finalMessage?.errorMessage).toBe("blocked by policy");

		await session.dispose();
		expect(session.ctx.disposed).toBe(true);
		await host.dispose();
	});
});
