import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

import {
	AcpAgentDriver,
	AcpConnection,
	AcpRpcError,
	acpElicitationContent,
	acpUserNote,
	buildAcpPromptContent,
	formatAcpQuestionAnswersText,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	parseAcpUsage,
	pickAcpPermissionOption,
	questionsFromAcpElicitation,
	toAcpMcpServers,
	type AcpLaunchSpec,
	type AcpRequestContext,
	type AcpServerRequest,
	type AcpUpdateContext,
} from "../../server/universal/acp/index.js";
import type { AgentCapabilities, AgentEventSink, AgentSubagentSink } from "../../server/universal/driver-base.js";

function makeFakeChild(
	onMessage?: (message: any, child: ReturnType<typeof makeFakeChild>) => unknown | Promise<unknown>,
) {
	// `session/update` carries the session id the adapter opened; track it like the real CLI does.
	let activeSessionId = "sess-1";
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		messages: [] as any[],
		stop: vi.fn(async () => true),
		emitJson(payload: Record<string, unknown>) {
			child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		},
		emitUpdate(update: Record<string, unknown>, sessionId = activeSessionId) {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (onMessage) {
				void Promise.resolve(onMessage(message, child)).then((result) => {
					if (result && typeof result === "object" && typeof (result as any).sessionId === "string") {
						activeSessionId = (result as any).sessionId;
					}
					if (result !== undefined && message.id !== undefined && message.method !== undefined) {
						if (result && typeof result === "object" && "__rpcError" in (result as any)) {
							child.emitJson({ id: message.id, error: (result as any).__rpcError });
						} else {
							child.emitJson({ id: message.id, result });
						}
					}
				});
			}
		}
	});
	return child;
}

function makeSink(overrides: Partial<AgentEventSink> = {}) {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
		onAskUserQuestions: vi.fn(),
		onSessionStarted: vi.fn(),
		...overrides,
	};
}

function makeSubagentSink() {
	return {
		onState: vi.fn(),
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onMessage: vi.fn(),
		onSubagentSpawned: vi.fn(),
	} satisfies AgentSubagentSink;
}

class TestAcpDriver extends AcpAgentDriver {
	readonly id = "test-acp";
	readonly name = "TestACP";
	readonly capabilities: AgentCapabilities = {
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: true,
		nativeAskUser: true,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
	};
	customUpdates: Array<{ update: Record<string, any>; replaying: boolean }> = [];
	customRequestHandler?: (
		req: AcpServerRequest,
		ctx: AcpRequestContext,
	) => Promise<{ handled: true; result: unknown } | { handled: false }>;
	cancelModeOverride: "request" | "notification" = "notification";

	protected override get cancelMode() {
		return this.cancelModeOverride;
	}

	protected override resolveLaunch(_cwd: string): AcpLaunchSpec {
		return { file: "test-acp-bin", args: ["acp", "--stdio"] };
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		this.customUpdates.push({ update, replaying: ctx.replaying });
	}

	protected override async onCustomRequest(request: AcpServerRequest, ctx: AcpRequestContext) {
		if (this.customRequestHandler) return this.customRequestHandler(request, ctx);
		return { handled: false as const };
	}
}

beforeEach(() => {
	spawnMock.mockReset();
});

describe("AcpConnection", () => {
	it("initializes, supports zero-timeout requests, and propagates AcpRpcError with code/data", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "demo" } };
			}
			if (msg.method === "slow/op") {
				return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 40));
			}
			if (msg.method === "fail/op") {
				return { __rpcError: { code: -32602, message: "Bad params", data: { field: "x" } } };
			}
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);

		const init = await conn.initialize();
		expect(init.protocolVersion).toBe(1);
		expect(conn.initializeResult?.agentInfo?.name).toBe("demo");
		expect(child.messages.some((m) => m.method === "initialized" && m.id === undefined)).toBe(true);

		// timeoutMs = 0 must NOT immediately time out
		const slow = await conn.request("slow/op", {}, 0);
		expect(slow).toEqual({ ok: true });

		await expect(conn.request("fail/op", {})).rejects.toMatchObject({
			name: "AcpRpcError",
			message: "Bad params",
			code: -32602,
			data: { field: "x" },
		});

		await conn.stop();
		expect(conn.isClosed).toBe(true);
	});

	it("rejects mismatched protocolVersion on initialize", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 99 };
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await expect(conn.initialize()).rejects.toThrow("Unsupported Demo ACP protocol version: 99");
		await conn.stop();
	});

	it("includes stderr in closeError when child exits unexpectedly", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		const pending = conn.request("session/new", {});
		child.stderr.write("fatal: auth token missing\n");
		child.emit("close", 1);
		await expect(pending).rejects.toThrow("Demo ACP exited before completion (1): fatal: auth token missing");
		expect(conn.closeError?.message).toContain("fatal: auth token missing");
	});

	it("supports notification mode for session/cancel without waiting for a response", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await conn.cancel("sess-42", "notification");
		expect(child.messages).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-42" } }]);
		await conn.stop();
	});

	it("单行上限按字节且与分块无关：整块到达的超大消息也不能被放过", async () => {
		for (const chunked of [false, true]) {
			const child = makeFakeChild();
			const conn = new AcpConnection(
				child as any,
				{ child: child as any, stop: child.stop, spec: { file: process.execPath, args: [], cmdLine: false } },
				"Demo ACP",
				() => {},
				async () => ({}),
			);
			const pending = conn.request("session/prompt", {}, 0);
			const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { big: "x".repeat(9 * 1024 * 1024) } })}\n`;
			if (chunked) {
				for (let i = 0; i < line.length; i += 64 * 1024) child.stdout.write(line.slice(i, i + 64 * 1024));
			} else {
				child.stdout.write(line);
			}
			await expect(pending).rejects.toThrow(/exceeds limit|closed/);
			expect(conn.isClosed).toBe(true);
		}
	});
});

describe("ACP protocol helpers", () => {
	it("converts enabled MCP servers to ACP format", () => {
		const list = toAcpMcpServers({
			pi_host: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer tok" } },
			local_fs: { command: "npx", args: ["-y", "mcp-fs"], env: { ROOT: "/tmp" } },
		});
		expect(list).toEqual([
			{
				name: "pi_host",
				type: "http",
				url: "http://127.0.0.1:9999/mcp",
				headers: [{ name: "Authorization", value: "Bearer tok" }],
			},
			{
				name: "local_fs",
				command: "npx",
				args: ["-y", "mcp-fs"],
				env: [{ name: "ROOT", value: "/tmp" }],
			},
		]);
	});

	it("builds prompt content with first-turn appendix, inline image, and file reference", () => {
		const blocks = buildAcpPromptContent(
			"inspect this",
			[{ path: "", imageData: "data:image/png;base64,aGVsbG8=" }, { path: "src/app.ts" }],
			{ systemPromptAppendix: "System rules", hasExistingSession: false, driverLabel: "Test" },
		);
		expect(blocks).toEqual([
			{ type: "text", text: 'System rules\n\ninspect this\nFile reference: "src/app.ts"' },
			{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
		]);

		const resumed = buildAcpPromptContent("next", undefined, {
			systemPromptAppendix: "System rules",
			hasExistingSession: true,
		});
		expect(resumed).toEqual([{ type: "text", text: "next" }]);
	});

	it("maps enum, multi-select, and freeform elicitation schemas both ways", () => {
		const schema = {
			type: "object",
			properties: {
				mode: {
					type: "string",
					title: "Mode",
					description: "Pick one",
					enum: ["fast", "safe"],
					enumNames: ["Fast", "Safe"],
				},
				tags: {
					type: "array",
					title: "Tags",
					items: { type: "string", enum: ["a", "b"] },
				},
				note: {
					type: "string",
					title: "Extra note",
				},
			},
		};
		const questions = questionsFromAcpElicitation(schema);
		expect(questions).toEqual([
			{ id: "mode", question: "Mode", detail: "Pick one", options: [{ label: "Fast" }, { label: "Safe" }] },
			{ id: "tags", question: "Tags", options: [{ label: "a" }, { label: "b" }], multiSelect: true },
			{ id: "note", question: "Extra note", options: [] },
		]);

		const content = acpElicitationContent(questions, schema, [
			{ id: "mode", selected: ["Safe"] },
			{ id: "tags", selected: ["a", "b"] },
			{ id: "note", selected: [], custom: "ship it" },
		]);
		expect(content).toEqual({ mode: "safe", tags: ["a", "b"], note: "ship it" });
	});

	it("maps Codex user_note companion fields and synthetic None-of-the-above option", () => {
		const codexSchema = {
			type: "object",
			required: ["q0"],
			properties: {
				q0: {
					type: "string",
					title: "What should we work on?",
					description: "Task",
					_meta: { codex: { isOther: true, isSecret: false } },
					oneOf: [
						{ const: "Fix bug", title: "Fix bug", description: "Debug an issue" },
						{ const: "Add feature", title: "Add feature" },
						{
							const: "None of the above",
							title: "None of the above",
							description: "Provide a different answer in the note field.",
						},
					],
				},
				q0_note: {
					type: "string",
					title: "Additional answer or note",
					_meta: { codex: { questionId: "q0", role: "user_note", isSecret: false } },
				},
			},
		};
		const questions = questionsFromAcpElicitation(codexSchema);
		expect(questions).toEqual([
			{
				id: "q0",
				question: "What should we work on?",
				detail: "Task",
				options: [{ label: "Fix bug", description: "Debug an issue" }, { label: "Add feature" }],
			},
		]);

		// Selected option + custom note writes to q0 and q0_note
		expect(
			acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: ["Fix bug"], custom: "in login" }]),
		).toEqual({
			q0: "Fix bug",
			q0_note: "in login",
		});

		// Freeform-only answer maps to synthetic "None of the above" + q0_note
		expect(acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: [], custom: "Refactor CSS" }])).toEqual(
			{
				q0: "None of the above",
				q0_note: "Refactor CSS",
			},
		);
	});

	it("maps Claude AskUserQuestion single-question message, multi-select anyOf, preview metadata, and _custom companion fields", () => {
		const singleSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "string",
					title: "Layout",
					oneOf: [
						{
							const: "Sidebar",
							title: "Sidebar",
							description: "Left nav",
							_meta: { "_claude/askUserQuestionOption": { preview: "[Nav] | [Body]" } },
						},
						{ const: "Tabs", title: "Tabs" },
					],
				},
				question_0_custom: { type: "string", title: "Other" },
			},
		};
		const singleQuestions = questionsFromAcpElicitation(singleSchema, "Which layout do you prefer?");
		expect(singleQuestions).toEqual([
			{
				id: "question_0",
				header: "Layout",
				question: "Which layout do you prefer?",
				options: [{ label: "Sidebar", description: "Left nav", preview: "[Nav] | [Body]" }, { label: "Tabs" }],
			},
		]);
		expect(
			acpElicitationContent(singleQuestions, singleSchema, [
				{ id: "question_0", selected: ["Sidebar"], custom: "collapsible" },
			]),
		).toEqual({
			question_0: "Sidebar",
			question_0_custom: "collapsible",
		});

		const multiSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "array",
					title: "Features",
					description: "Select features to include",
					items: {
						anyOf: [
							{ const: "Auth", title: "Auth", description: "OAuth2" },
							{ const: "Search", title: "Search" },
						],
					},
				},
				question_0_custom: { type: "string", title: "Other" },
				question_1: {
					type: "string",
					title: "Runtime",
					description: "Pick target runtime",
					oneOf: [
						{ const: "Node", title: "Node" },
						{ const: "Bun", title: "Bun" },
					],
				},
				question_1_custom: { type: "string", title: "Other" },
			},
		};
		const multiQuestions = questionsFromAcpElicitation(multiSchema, "Please answer the following questions.");
		expect(multiQuestions).toEqual([
			{
				id: "question_0",
				header: "Features",
				question: "Select features to include",
				options: [{ label: "Auth", description: "OAuth2" }, { label: "Search" }],
				multiSelect: true,
			},
			{
				id: "question_1",
				header: "Runtime",
				question: "Pick target runtime",
				options: [{ label: "Node" }, { label: "Bun" }],
			},
		]);
		expect(
			acpElicitationContent(multiQuestions, multiSchema, [
				{ id: "question_0", selected: ["Auth", "Search"], custom: "Audit log" },
				{ id: "question_1", selected: [], custom: "Deno" },
			]),
		).toEqual({
			question_0: ["Auth", "Search"],
			question_0_custom: "Audit log",
			question_1_custom: "Deno",
		});
	});

	it("extracts tool metadata, diff content, usage, and permission outcomes", () => {
		expect(extractAcpToolName({ title: "Edit file" })).toBe("Edit file");
		expect(extractAcpToolArgs({ rawInput: { path: "a.ts" } })).toEqual({ path: "a.ts" });
		expect(
			extractAcpToolArgs({
				name: "exec_command",
				title: "Read file 'src/a.ts'",
				locations: [{ path: "src/a.ts" }],
			}),
		).toEqual({ path: "src/a.ts", title: "Read file 'src/a.ts'" });
		expect(
			extractAcpToolOutput({
				status: "completed",
				content: [{ type: "diff", path: "a.ts", newText: "+line" }],
			}),
		).toEqual({ output: "[diff a.ts]\n+line" });
		expect(
			extractAcpToolOutput({
				status: "in_progress",
				_meta: { terminal_output_delta: { data: "hello\n", terminal_id: "cmd-1" } },
			}),
		).toEqual({ output: "hello\n" });
		expect(
			parseAcpUsage(
				{ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25, totalTokens: 125 },
				{ contextWindow: 64_000, contextUsed: 4_200 },
			),
		).toEqual({
			inputTokens: 70,
			cacheReadTokens: 30,
			outputTokens: 25,
			contextTokens: 4_200,
			contextWindow: 64_000,
		});
		// 适配器已自己扣过缓存的（claude / codex）不再重复减
		expect(
			parseAcpUsage({ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25 }, { inputIncludesCache: false })
				?.inputTokens,
		).toBe(100);
		// 没有 usage_update.used 时退回回合累加值（旧行为，保底不丢数）
		expect(
			parseAcpUsage({ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25, totalTokens: 125 })?.contextTokens,
		).toBe(125);
		const params = {
			options: [
				{ optionId: "allow-1", kind: "allow_once" },
				{ optionId: "deny-1", kind: "reject_once" },
			],
		};
		expect(formatAcpPermissionResponse(params, "approve")).toEqual({
			outcome: { outcome: "selected", optionId: "allow-1" },
		});
		expect(formatAcpPermissionResponse(params, "deny")).toEqual({
			outcome: { outcome: "selected", optionId: "deny-1" },
		});
		expect(formatAcpPermissionResponse(params, "cancel")).toEqual({
			outcome: { outcome: "cancelled" },
		});
	});

	it("批准不兜到 reject_* 上：没有 allow_* 就回 cancelled", () => {
		// 只有拒绝选项：approve 绝不能选中它（审核了放行、引擎却按拒绝执行）。
		const onlyReject = {
			options: [
				{ optionId: "r1", kind: "reject_once" },
				{ optionId: "r2", kind: "reject_always" },
			],
		};
		expect(pickAcpPermissionOption(onlyReject.options, "approve")).toBeUndefined();
		expect(formatAcpPermissionResponse(onlyReject, "approve")).toEqual({ outcome: { outcome: "cancelled" } });
		// 没说 kind 的老适配器仍允许兜底（否则停用一切自定义 kind）。
		expect(pickAcpPermissionOption([{ optionId: "x" }], "approve")).toBe("x");
		// deny 反向同理：没有 reject_* 不拿 allow_* 顶。
		expect(pickAcpPermissionOption([{ optionId: "a1", kind: "allow_once" }], "deny")).toBeUndefined();
	});
});

describe("AcpAgentDriver", () => {
	it("bridges session/request_permission to host approvals, streams tool updates, and exposes slash commands", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({
					sessionUpdate: "available_commands_update",
					availableCommands: [{ name: "compact", description: "Compact context" }],
				});
				child.emitUpdate({
					sessionUpdate: "tool_call",
					toolCallId: "t1",
					title: "bash",
					rawInput: { command: "ls" },
					status: "in_progress",
				});
				child.emitUpdate({
					sessionUpdate: "tool_call_update",
					toolCallId: "t1",
					status: "in_progress",
					content: [{ type: "text", text: "partial output" }],
				});
				child.emitJson({
					id: "perm-req-1",
					method: "session/request_permission",
					params: {
						sessionId: "acp-1",
						toolCall: { toolCallId: "t1", name: "bash", rawInput: { command: "rm -rf tmp" } },
						options: [
							{ optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
							{ optionId: "opt-deny", kind: "reject_once", name: "Reject" },
						],
					},
				});
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		let approvalId = "";
		const sink = makeSink({
			supportsApproval: true,
			onApprovalRequest: vi.fn((reqId) => {
				approvalId = reqId;
			}),
		});
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

		await vi.waitFor(() => expect(approvalId).not.toBe(""));
		expect(sink.onToolUpdate).toHaveBeenCalledWith("t1", "partial output");
		expect(await driver.respondApproval(approvalId, "approve")).toBe(true);

		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "perm-req-1")?.result).toEqual({
				outcome: { outcome: "selected", optionId: "opt-allow" },
			}),
		);

		child.emitUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "t1",
			status: "completed",
			content: [{ type: "text", text: "final output" }],
		});
		child.emitUpdate({ sessionUpdate: "custom_vendor_event", payload: 123 });
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		});
		await done;

		expect(sink.onToolEnd).toHaveBeenCalledWith("t1", { output: "final output" });
		expect(driver.customUpdates).toEqual([
			{ update: { sessionUpdate: "custom_vendor_event", payload: 123 }, replaying: false },
		]);
		expect(driver.consumeSlashCommandsChanged()).toBe(true);
		expect(driver.consumeSlashCommandsChanged()).toBe(false);
		expect(driver.handlesNativeSlashCommand("/compact")).toBe(true);
		expect(await driver.getSlashCommands()).toEqual([
			{ name: "compact", description: "Compact context", source: "builtin" },
		]);
	});

	it("injects a steered prompt through _session/steering with attachment notes", async () => {
		let pendingPromptId: number | undefined;
		const steerParams: any[] = [];
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true },
					_meta: { steering: { supported: true } },
				};
			}
			if (msg.method === "session/new") return { sessionId: "acp-steer-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				return undefined;
			}
			if (msg.method === "_session/steering") {
				steerParams.push(msg.params);
				return { outcome: "injected" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		const sink = makeSink();
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());

		expect(await driver.steer("more", [{ path: "src/app.ts" }])).toBe("injected");
		expect(steerParams).toHaveLength(1);
		expect(steerParams[0]).toMatchObject({
			sessionId: "acp-steer-1",
			_meta: { steering: { idleBehavior: "promptRequired" } },
		});
		expect(steerParams[0].prompt).toEqual([{ type: "text", text: 'more\nFile reference: "src/app.ts"' }]);

		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;
	});

	it("maps steering outcomes and stops retrying when the adapter has no steering method", async () => {
		const makeChild = (outcome: Record<string, unknown> | undefined) =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") {
					// 适配器广告为真：只有广告了才会真的发这次 RPC（见上面的能力位用例）。
					return {
						protocolVersion: 1,
						agentCapabilities: { loadSession: true },
						_meta: { steering: { supported: true } },
					};
				}
				if (msg.method === "session/new") return { sessionId: "acp-steer-2" };
				if (msg.method === "session/prompt") return undefined;
				if (msg.method === "_session/steering") return outcome;
				return undefined;
			});

		const idleChild = makeChild({ outcome: "promptRequired" });
		spawnMock.mockReturnValueOnce(idleChild);
		const idleDriver = new TestAcpDriver(process.cwd());
		const idleDone = idleDriver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(idleChild.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(await idleDriver.steer("later")).toBe("idle");
		idleChild.emitJson({
			id: idleChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await idleDone;

		const missingChild = makeChild({ __rpcError: { code: -32601, message: "Method not found" } });
		spawnMock.mockReturnValueOnce(missingChild);
		const missingDriver = new TestAcpDriver(process.cwd());
		const missingDone = missingDriver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(missingChild.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(await missingDriver.steer("first")).toBe("unsupported");
		expect(await missingDriver.steer("second")).toBe("unsupported");
		expect(missingChild.messages.filter((m) => m.method === "_session/steering")).toHaveLength(1);
		missingChild.emitJson({
			id: missingChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await missingDone;
	});

	it("derives the steer capability from the advertisement, one-way", async () => {
		const makeChild = (advertise: boolean | undefined) =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") {
					return {
						protocolVersion: 1,
						agentCapabilities: { loadSession: true },
						_meta: advertise === undefined ? {} : { steering: { supported: advertise } },
					};
				}
				if (msg.method === "session/new") return { sessionId: "acp-cap-1" };
				if (msg.method === "session/prompt") return undefined;
				if (msg.method === "_session/steering") return { outcome: "injected" };
				return undefined;
			});

		const settle = async (driver: TestAcpDriver, child: ReturnType<typeof makeChild>) => {
			const done = driver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
			await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
			return { done };
		};

		// 广告为 false：能力位立刻关掉，输入框不再给「插队」。
		const deniedChild = makeChild(false);
		spawnMock.mockReturnValueOnce(deniedChild);
		const denied = new TestAcpDriver(process.cwd());
		const { done: deniedDone } = await settle(denied, deniedChild);
		expect(denied.getEngineCapabilities().steer).toBe(false);
		expect(await denied.steer("x")).toBe("unsupported");
		deniedChild.emitJson({
			id: deniedChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await deniedDone;

		// 广告为 true：能力位为真，注入可用。
		const grantedChild = makeChild(true);
		spawnMock.mockReturnValueOnce(grantedChild);
		const granted = new TestAcpDriver(process.cwd());
		const { done: grantedDone } = await settle(granted, grantedChild);
		expect(granted.getEngineCapabilities().steer).toBe(true);
		expect(await granted.steer("y")).toBe("injected");
		grantedChild.emitJson({
			id: grantedChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await grantedDone;

		// 广告缺省：适配器没说自己支持 ⇒ 没有通道。驱动不替它猜，也不发一次白等的 RPC。
		const silentChild = makeChild(undefined);
		spawnMock.mockReturnValueOnce(silentChild);
		const silent = new TestAcpDriver(process.cwd());
		const { done: silentDone } = await settle(silent, silentChild);
		expect(silent.getEngineCapabilities().steer).toBe(false);
		expect(await silent.steer("z")).toBe("unsupported");
		expect(silentChild.messages.filter((m) => m.method === "_session/steering")).toHaveLength(0);
		silentChild.emitJson({
			id: silentChild.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await silentDone;
	});

	it("never re-enables the steer capability after the adapter proves the method missing", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				// 先广告为真，再在真正调用时暴露 -32601（老适配器）。
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true },
					_meta: { steering: { supported: true } },
				};
			}
			if (msg.method === "session/new") return { sessionId: "acp-cap-2" };
			if (msg.method === "session/prompt") return undefined;
			if (msg.method === "_session/steering") return { __rpcError: { code: -32601, message: "Method not found" } };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));

		expect(driver.getEngineCapabilities().steer).toBe(true);
		expect(await driver.steer("first")).toBe("unsupported");
		expect(driver.getEngineCapabilities().steer).toBe(false);
		// 单向：第二次直接拒，不再发 RPC（否则每次点击都白等一次超时）。
		expect(await driver.steer("second")).toBe("unsupported");
		expect(child.messages.filter((m) => m.method === "_session/steering")).toHaveLength(1);
		child.emitJson({
			id: child.messages.find((m) => m.method === "session/prompt")?.id,
			result: { stopReason: "end_turn" },
		});
		await done;
	});

	it("returns idle when no turn is running", async () => {
		const driver = new TestAcpDriver(process.cwd());
		expect(await driver.steer("nobody home")).toBe("idle");
	});

	it("protects host-owned slash commands, preserves argumentHint, and caches commands in dataDir", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "acp-cmd-cache-"));
		try {
			let pendingPromptId: number | undefined;
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
				if (msg.method === "session/new") return { sessionId: "acp-cache-1" };
				if (msg.method === "session/prompt") {
					pendingPromptId = msg.id;
					child.emitUpdate({
						sessionUpdate: "available_commands_update",
						availableCommands: [
							{ name: "model", description: "ACP model" },
							{ name: "new", description: "ACP new" },
							{ name: "review", description: "Review changes", input: { hint: "[target]" } },
						],
					});
					return undefined;
				}
				return undefined;
			});
			spawnMock.mockReturnValueOnce(child);

			const driver1 = new TestAcpDriver(process.cwd(), { dataDir });
			const sink = makeSink();
			const done = driver1.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
			await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
			child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
			await done;

			expect(driver1.handlesNativeSlashCommand("model")).toBe(false);
			expect(driver1.handlesNativeSlashCommand("new")).toBe(false);
			expect(driver1.handlesNativeSlashCommand("review")).toBe(true);
			expect(await driver1.getSlashCommands()).toEqual([
				{ name: "review", description: "Review changes", argumentHint: "[target]", source: "builtin" },
			]);

			const driver2 = new TestAcpDriver(process.cwd(), { dataDir });
			expect(driver2.handlesNativeSlashCommand("review")).toBe(true);
			expect(await driver2.getSlashCommands()).toEqual([
				{ name: "review", description: "Review changes", argumentHint: "[target]", source: "builtin" },
			]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	it("falls back to session/new when agentCapabilities.loadSession is false and routes custom requests", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
			if (msg.method === "session/new") return { sessionId: "fresh-1" };
			if (msg.method === "session/prompt") {
				child.emitJson({ id: "custom-1", method: "fs/read_text_file", params: { path: "README.md" } });
				child.emitJson({ id: "unknown-1", method: "unknown/method", params: {} });
				return new Promise((resolve) =>
					setTimeout(() => resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }), 30),
				);
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		driver.customRequestHandler = async (req) => {
			if (req.method === "fs/read_text_file") return { handled: true, result: { content: "hello" } };
			return { handled: false };
		};
		await driver.resumeSession("stale-session");
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);

		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.some((m) => m.method === "session/new")).toBe(true);
		expect(child.messages.find((m) => m.id === "custom-1")?.result).toEqual({ content: "hello" });
		expect(child.messages.find((m) => m.id === "unknown-1")?.error).toMatchObject({ code: -32601 });
		expect(driver.getActiveSessionId()).toBe("fresh-1");
	});

	it("uses session/resume instead of session/load when agent advertises sessionCapabilities.resume without loadSession", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } };
			}
			if (msg.method === "session/resume") return { sessionId: msg.params.sessionId };
			if (msg.method === "session/prompt") {
				return new Promise((resolve) => setTimeout(() => resolve({ stopReason: "end_turn" }), 5));
			}
			return {};
		});

		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("dsh-sess-1");
		const sink = makeSink();
		await driver.sendPrompt("follow up", undefined, sink as unknown as AgentEventSink);

		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.some((m) => m.method === "session/resume")).toBe(true);
		expect(driver.getActiveSessionId()).toBe("dsh-sess-1");
	});

	it("把 usage_update 的 used/size 当成上下文占用与窗口回给底座", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-ctx" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({ sessionUpdate: "usage_update", used: 41_000, size: 200_000 });
				child.emitUpdate({ sessionUpdate: "usage_update", used: 52_500, size: 200_000 });
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const sink = makeSink();
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		// 回合累加值是各轮之和（1000+200），不能当占用：占用只能是最后一条 usage_update.used。
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
		});
		await done;

		const meta = (sink.onTurnComplete as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(meta.usage.contextTokens).toBe(52_500);
		expect(meta.usage.contextWindow).toBe(200_000);
	});

	it("干净收场不关连接：`onTurnComplete` 里排下一回合直接复用同一连接", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `acp-next-${children.length}` };
				if (msg.method === "session/prompt") {
					// 第二轮的输出只能进第二轮的 sink（rebind 的唯一判据）。
					const text = msg.params.prompt[0].text.includes("second") ? "second-answer" : "first-answer";
					child.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
					return { stopReason: "end_turn" };
				}
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				return undefined;
			});
			children.push(child);
			return child;
		});

		const driver = new TestAcpDriver(process.cwd());
		const secondSink = makeSink();
		let second: Promise<void> | undefined;
		const firstSink = makeSink({
			onTurnComplete: () => {
				// 宿主就是这样把排队的问题顺延下去的：回调里就发下一回合。
				second = driver.sendPrompt("second", undefined, secondSink as unknown as AgentEventSink);
			},
		});
		await driver.sendPrompt("first", undefined, firstSink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(second).toBeDefined());
		await second;
		expect(firstSink.onError).not.toHaveBeenCalled();
		expect(secondSink.onError).not.toHaveBeenCalled();
		expect(secondSink.onTurnComplete).toHaveBeenCalledTimes(1);
		// 跨轮保活：整个对话只起一次进程，第二句落在同一条 stdio 上。
		expect(children).toHaveLength(1);
		const prompts = children[0]!.messages.filter((m: any) => m.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(JSON.stringify(prompts[1].params.prompt)).toContain("second");
		// 复用的连接换了听众：上一轮的 sink 不得再收到任何一帧。
		expect(firstSink.onTextDelta).toHaveBeenCalledWith("first-answer");
		expect(firstSink.onTextDelta).not.toHaveBeenCalledWith("second-answer");
		expect(secondSink.onTextDelta).toHaveBeenCalledWith("second-answer");
	});

	it("空闲超过保活上限就关掉这一代，下一句重新起进程", async () => {
		vi.useFakeTimers();
		try {
			const children: Array<ReturnType<typeof makeFakeChild>> = [];
			spawnMock.mockImplementation(() => {
				const child = makeFakeChild((msg) => {
					if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
					if (msg.method === "session/new") return { sessionId: `idle-${children.length}` };
					if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
					if (msg.method === "session/prompt") return { stopReason: "end_turn" };
					return undefined;
				});
				children.push(child);
				return child;
			});
			const driver = new TestAcpDriver(process.cwd());
			await driver.sendPrompt("one", undefined, makeSink() as unknown as AgentEventSink);
			expect(children).toHaveLength(1);
			// 一句话都没说的对话不该一直占着引擎进程。
			await vi.advanceTimersByTimeAsync(121_000);
			expect(children).toHaveLength(1);
			await driver.sendPrompt("two", undefined, makeSink() as unknown as AgentEventSink);
			expect(children).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("进程在空闲期死掉不算这一轮失败：下一轮换个新进程接着说", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `dead-${children.length}` };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			});
			children.push(child);
			return child;
		});
		const driver = new TestAcpDriver(process.cwd());
		await driver.sendPrompt("one", undefined, makeSink() as unknown as AgentEventSink);
		children[0]!.emit("close", 0);
		const sink = makeSink();
		await driver.sendPrompt("two", undefined, sink as unknown as AgentEventSink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(children).toHaveLength(2);
	});

	it("子行跨轮存活：同一代的第二句不重播重放，也不清子会话", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "root-keep" };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") {
					// 子会话公告必须落在回合里：收场之后的帧会被丢弃。
					child.emitUpdate({ sessionUpdate: "subagent_update", sessionId: "child-1", title: "Kid" }, "root-keep");
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
			children.push(child);
			return child;
		});
		const onSubagentReset = vi.fn();
		const onSubagentSpawned = vi.fn().mockReturnValue(makeSubagentSink());
		const sink = makeSink({ onSubagentReset, onSubagentSpawned } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());
		await driver.sendPrompt("one", undefined, sink as unknown as AgentEventSink);
		expect(onSubagentSpawned).toHaveBeenCalledTimes(1);
		expect(onSubagentReset).toHaveBeenCalledTimes(1);
		await driver.sendPrompt("two", undefined, sink as unknown as AgentEventSink);
		// 第二轮复用同一代：不重放、不清子行——这正是“子代理转录不再每轮被抹掉”的判据。
		expect(onSubagentReset).toHaveBeenCalledTimes(1);
	});

	it("复用的连接每轮重跑 configureSession：两轮之间换模型要生效", async () => {
		class ConfigureCountingDriver extends TestAcpDriver {
			configureCalls = 0;
			protected override async configureSession(): Promise<void> {
				this.configureCalls += 1;
			}
		}
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: "cfg-0" };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			});
			children.push(child);
			return child;
		});
		const driver = new ConfigureCountingDriver(process.cwd());
		await driver.sendPrompt("one", undefined, makeSink() as unknown as AgentEventSink);
		await driver.sendPrompt("two", undefined, makeSink() as unknown as AgentEventSink);
		expect(children).toHaveLength(1);
		expect(driver.configureCalls).toBe(2);
	});

	it("复用的连接在空闲期死了（会话已结束）：换一代重发一次，用户看不到这条错误", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const index = children.length;
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `alive-${index}` };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") {
					// 第一代：第一轮正常；第二轮（复用）以一个字节都没产出的 RPC 错误失败，
					// 就是适配器在 `queryClosed` 时抛的那一条。
					if (index === 0 && child.messages.filter((m: any) => m.method === "session/prompt").length === 2) {
						return {
							__rpcError: { code: -32603, message: "The Claude Agent session has ended. Please start a new session." },
						};
					}
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
			children.push(child);
			return child;
		});
		const driver = new TestAcpDriver(process.cwd());
		await driver.sendPrompt("one", undefined, makeSink() as unknown as AgentEventSink);
		const second = makeSink();
		await driver.sendPrompt("two", undefined, second as unknown as AgentEventSink);
		// 换代重发：第二条消息在新进程上照常收场，错误不上浮。
		expect(second.onError).not.toHaveBeenCalled();
		expect(second.onTurnComplete).toHaveBeenCalledTimes(1);
		expect(children).toHaveLength(2);
		expect(children[1]!.messages.some((m: any) => m.method === "session/load")).toBe(true);
	});

	it("已经产出过内容就不重发：重试只留给「prompt 根本没进去」的情况", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		let promptCount = 0;
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: "half-0" };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") {
					promptCount += 1;
					// 第二轮先吐一帧再失败：内容已经上屏，重发会造成重复。
					if (promptCount === 2) {
						child.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
						return { __rpcError: { code: -32603, message: "boom" } };
					}
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
			children.push(child);
			return child;
		});
		const driver = new TestAcpDriver(process.cwd());
		await driver.sendPrompt("one", undefined, makeSink() as unknown as AgentEventSink);
		const second = makeSink();
		await driver.sendPrompt("two", undefined, second as unknown as AgentEventSink);
		expect(second.onError).toHaveBeenCalledTimes(1);
		expect(children).toHaveLength(1);
	});

	it("取消会退掉这一代：下一轮回退到新连接，且不等上一代的收场", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `acp-abort-${children.length}` };
				// 第一轮故意不回复：回合要一直在跑，abort() 才落在一个“正在说话”的回合上。
				if (msg.method === "session/prompt") return children.length === 1 ? undefined : { stopReason: "end_turn" };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				return undefined;
			});
			children.push(child);
			return child;
		});

		const driver = new TestAcpDriver(process.cwd());
		const first = driver.sendPrompt("first", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(children).toHaveLength(1));
		await vi.waitFor(() => expect(children[0]!.messages.some((m: any) => m.method === "session/prompt")).toBe(true));
		await driver.abort();
		await first;
		// 取消把整代关掉：下一条消息必须重新起进程（不能接着一条被 cancel 过的会话发）。
		await driver.sendPrompt("after-abort", undefined, makeSink() as unknown as AgentEventSink);
		expect(children).toHaveLength(2);
	});

	it("把 ACP 压缩生命周期转给压缩回调，不再落到 onCustomUpdate", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-compact" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" });
				child.emitUpdate({
					sessionUpdate: "compaction_summary_chunk",
					compactionId: "cmp-1",
					content: { type: "text", text: "part" },
				});
				child.emitUpdate({
					sessionUpdate: "compaction_update",
					compactionId: "cmp-1",
					status: "completed",
					summary: [{ type: "text", text: "full summary" }],
				});
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const sink = makeSink({
			onCompactionUpdate: vi.fn(),
			onCompactionSummaryChunk: vi.fn(),
		});
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;

		expect(sink.onCompactionUpdate).toHaveBeenNthCalledWith(1, { compactionId: "cmp-1", status: "in_progress" });
		expect(sink.onCompactionSummaryChunk).toHaveBeenCalledWith({ compactionId: "cmp-1", text: "part" });
		expect(sink.onCompactionUpdate).toHaveBeenNthCalledWith(2, {
			compactionId: "cmp-1",
			status: "completed",
			summary: "full summary",
		});
		expect(driver.customUpdates).toHaveLength(0);
	});

	it("forks natively when sessionCapabilities.fork is advertised and returns empty string otherwise", async () => {
		const supportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } };
			}
			if (msg.method === "session/fork") {
				return { sessionId: `${msg.params.sessionId}-forked` };
			}
			return undefined;
		});
		const unsupportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, load: {} } } };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(supportedChild).mockReturnValueOnce(unsupportedChild);

		const driver = new TestAcpDriver(process.cwd());
		expect(await driver.forkSession("sess-1")).toBe("sess-1-forked");
		expect(supportedChild.messages.some((m) => m.method === "session/fork")).toBe(true);

		expect(await driver.forkSession("sess-1")).toBe("");
		expect(unsupportedChild.messages.some((m) => m.method === "session/fork")).toBe(false);
	});

	it("routes native subagent traffic to the child sink, including a nested grandchild", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "root-1" };
			if (msg.method === "session/cancel") return {};
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Explore",
						description: "explore",
						capabilities: { cancel: {} },
						state: { state: "running" },
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "launch-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "launch-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child text" } },
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "ct-1",
						status: "completed",
						content: [{ type: "text", text: "ok" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "grand-1",
						title: "Grand",
						description: "test",
						state: { state: "running" },
					},
					"child-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grand text" } },
					"grand-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						state: { state: "idle", stopReason: "end_turn" },
					},
					"root-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "reply-1",
						senderSessionId: "child-1",
						recipientSessionId: "root-1",
						content: [{ type: "text", text: "done" }],
					},
					"root-1",
				);
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const grandSink = makeSubagentSink();
		childSink.onSubagentSpawned.mockReturnValue(grandSink);
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentMessage = vi.fn();
		const onSubagentReset = vi.fn();
		const sink = makeSink({
			onSubagentSpawned,
			onSubagentMessage,
			onSubagentReset,
		} as Partial<AgentEventSink>);

		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(pendingPromptId).toBeDefined());
		await vi.waitFor(() => expect(onSubagentSpawned).toHaveBeenCalled());

		// Only a child that advertised `capabilities.cancel` may receive `session/cancel`;
		// the sibling/unadvertised grandchild is rejected locally.
		expect(await driver.cancelSubagent("grand-1")).toBe(false);
		expect(await driver.cancelSubagent("child-1")).toBe(true);
		expect(child.messages.filter((m) => m.method === "session/cancel").map((m) => m.params.sessionId)).toEqual([
			"child-1",
		]);

		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;

		expect(onSubagentReset).toHaveBeenCalled();
		expect(onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "child-1",
				parentSessionId: "root-1",
				title: "Explore",
				capabilities: { cancel: true },
			}),
		);
		expect(childSink.onMessage).toHaveBeenCalledWith(
			expect.objectContaining({ senderSessionId: "root-1", recipientSessionId: "child-1" }),
		);
		expect(childSink.onTextDelta).toHaveBeenCalledWith("child text");
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-1", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-1", { output: "ok" });
		expect(childSink.onState).toHaveBeenCalledWith(
			expect.objectContaining({ state: { state: "idle", stopReason: "end_turn" } }),
		);
		expect(childSink.onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "grand-1", parentSessionId: "child-1" }),
		);
		expect(grandSink.onTextDelta).toHaveBeenCalledWith("grand text");
		// 子会话的文本/工具不能落到主会话；主会话只收到两条 session_message 视图。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(sink.onToolStart).not.toHaveBeenCalled();
		expect(onSubagentMessage).toHaveBeenCalledTimes(2);
	});

	it("rebuilds replayed child history without replaying the root transcript", async () => {
		const childSink = makeSubagentSink();
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentSpawned, onSubagentReset } as Partial<AgentEventSink>);
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Replayed",
						description: "explore",
						state: { state: "running" },
					},
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed root" } },
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed child" } },
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("root-1");
		await driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

		expect(onSubagentReset).toHaveBeenCalled();
		expect(childSink.onTextDelta).toHaveBeenCalledWith("replayed child");
		// 主会话自己的历史已经在 keel 自己的转录里，重放不能再来一遍。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(driver.customUpdates.some((entry) => entry.replaying)).toBe(true);
	});

	/**
	 * 实时回合与历史重放共用**同一份** `session/update` 路由（`routeSessionUpdate`）。
	 * 从前两条路径各写一遍：凡只加在实时那边的帧（计划板/压缩/用量）重放就看不见，
	 * 这条守卫把「重放也要喂计划板、但根压缩卡不许重复」钉住。
	 */
	it("重放与实时共用同一条 session/update 路由：计划板照喂，根压缩卡不重复", async () => {
		const onPlanUpdate = vi.fn();
		const onCompactionUpdate = vi.fn();
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate(
					{
						sessionUpdate: "plan_update",
						plan: { planId: "plan", type: "items", entries: [{ content: "replayed step", status: "in_progress" }] },
					},
					"root-1",
				);
				child.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" }, "root-1");
				return { sessionId: "root-1" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink({ onPlanUpdate, onCompactionUpdate });
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);
		expect(onPlanUpdate).toHaveBeenCalledWith([{ id: "1", content: "replayed step", status: "in_progress" }]);
		// 根对话的压缩卡已经随 keel 自己的消息存储落盘，重放再插一次就是重复。
		expect(onCompactionUpdate).not.toHaveBeenCalled();
	});

	it("replays only native child history through session/load, without sending a prompt", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate(
					{
						sessionUpdate: "subagent_update",
						sessionId: "child-1",
						title: "Old child",
						description: "explore",
						capabilities: { cancel: {} },
						state: { state: "idle", stopReason: "end_turn" },
					},
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root replay" } },
					"root-1",
				);
				child.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child replay" } },
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "completed",
						content: [{ type: "text", text: "ok" }],
					},
					"child-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "session_message",
						messageId: "m-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					},
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const onSubagentSpawned = vi.fn().mockReturnValue(childSink);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentSpawned, onSubagentReset } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);

		expect(onSubagentReset).toHaveBeenCalled();
		expect(onSubagentSpawned).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: "child-1",
				replaying: true,
				capabilities: { cancel: true },
			}),
		);
		expect(childSink.onTextDelta).toHaveBeenCalledWith("child replay");
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-1", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-1", { output: "ok" });
		expect(childSink.onMessage).toHaveBeenCalledWith(
			expect.objectContaining({ senderSessionId: "root-1", replaying: true }),
		);
		// 主会话历史已由宿主保存；重放只重建子会话。
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/prompt")).toBe(false);
		// replay closes its transient connection instead of keeping the CLI alive.
		expect(child.stdin.writableEnded).toBe(true);
	});

	it("does not replay when the agent cannot load sessions", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize")
				return { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } } };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const onSubagentReset = vi.fn();
		const sink = makeSink({ onSubagentReset } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(false);
		expect(onSubagentReset).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.stdin.writableEnded).toBe(true);

		// 能力是二进制的属性：记住了就不再为每次切换会话白起一个进程。
		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(false);
		expect(spawnMock).toHaveBeenCalledTimes(1);
	});

	it("accumulates a replayed child's streamed tool output instead of trusting the last frame", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate({ sessionUpdate: "subagent_update", sessionId: "child-1", title: "Old child" }, "root-1");
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "ct-9",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"child-1",
				);
				for (const data of ["a\n", "b\n"]) {
					child.emitUpdate(
						{
							sessionUpdate: "tool_call_update",
							toolCallId: "ct-9",
							status: "in_progress",
							_meta: { terminal_output_delta: { data } },
						},
						"child-1",
					);
				}
				// 收尾帧只带退出码：真正的内容在增量里。
				child.emitUpdate(
					{ sessionUpdate: "tool_call_update", toolCallId: "ct-9", status: "completed", rawOutput: { exit_code: 0 } },
					"child-1",
				);
				return { sessionId: "root-1" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const childSink = makeSubagentSink();
		const sink = makeSink({ onSubagentSpawned: vi.fn().mockReturnValue(childSink) } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);
		expect(childSink.onToolStart).toHaveBeenCalledWith("ct-9", "bash", { command: "ls" });
		expect(childSink.onToolEnd).toHaveBeenCalledWith("ct-9", { output: "a\nb\n" });
	});

	it("runs the same per-run cleanup a live turn runs after a replay", async () => {
		class CleanupAcpDriver extends TestAcpDriver {
			cleanups = 0;
			protected override async afterRunCleanup(): Promise<void> {
				this.cleanups += 1;
			}
		}
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") return { sessionId: "root-1" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink();
		const driver = new CleanupAcpDriver(process.cwd());

		expect(await driver.replaySession("root-1", sink as unknown as AgentEventSink)).toBe(true);
		// codex-acp 的模型改写代理只听在回环端口上，关它靠的正是这一钩子。
		expect(driver.cleanups).toBe(1);
	});

	it("重放被 abort 抢先时仍然跑 per-run 清理", async () => {
		class CleanupAcpDriver extends TestAcpDriver {
			cleanups = 0;
			protected override async afterRunCleanup(): Promise<void> {
				this.cleanups += 1;
			}
		}
		let child!: ReturnType<typeof makeFakeChild>;
		child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				// 重放进行中被 abort：abort 先开同一次 release，重放自己的回调就不会执行。
				void driver.abort();
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = new CleanupAcpDriver(process.cwd());
		void driver.replaySession("root-1", makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(driver.cleanups).toBe(1));
	});

	it("maps ACP sessionUpdate=plan entries to normalized PlanStep[] and ignores replayed plan updates", async () => {
		const onPlanUpdate = vi.fn();
		const sink = makeSink({ onPlanUpdate });
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/load") {
				child.emitUpdate({
					sessionUpdate: "plan",
					entries: [{ content: "stale replayed step", status: "pending" }],
				});
				return { sessionId: "sess-1" };
			}
			if (msg.method === "session/prompt") {
				child.emitUpdate({
					sessionUpdate: "plan",
					entries: [
						{ content: "Inspect codebase", priority: "high", status: "completed" },
						{ content: "Implement feature", priority: "medium", status: "in_progress" },
						{ content: "Run tests", priority: "low", status: "pending" },
					],
				});
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("sess-1");
		await driver.sendPrompt("plan this", undefined, sink as unknown as AgentEventSink);

		expect(onPlanUpdate).toHaveBeenCalledTimes(1);
		expect(onPlanUpdate).toHaveBeenCalledWith([
			{ id: "1", content: "Inspect codebase", status: "done" },
			{ id: "2", content: "Implement feature", status: "in_progress" },
			{ id: "3", content: "Run tests", status: "pending" },
		]);
	});

	/**
	 * 收场不能挂在宿主回调「执行完」之后：`finalizeTurn` 里有落盘、快照、onRunEvent，
	 * 任何一处抛错都不能让 `run.done` 悬着——它一悬，`stopRun` 的关闭回调就永远等不到，
	 * 槽停在 sealed，之后每一轮都堵在 `closeBarrier()`，连接与子进程也收不掉。
	 */
	it("宿主收场回调抛错时仍必须收场，且下一轮照常开", async () => {
		const children: Array<ReturnType<typeof makeFakeChild>> = [];
		spawnMock.mockImplementation(() => {
			const child = makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
				if (msg.method === "session/new") return { sessionId: `acp-next-${children.length}` };
				if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			});
			children.push(child);
			return child;
		});

		const driver = new TestAcpDriver(process.cwd());
		const firstSink = makeSink({
			onTurnComplete: () => {
				// 宿主侧收场抛错（落盘失败 / 快照异常）不应该把驱动拖死。
				throw new Error("host finalize blew up");
			},
		});
		const outcome = await Promise.race([
			driver.sendPrompt("first", undefined, firstSink as unknown as AgentEventSink).then(() => "settled" as const),
			new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1500)),
		]);
		expect(outcome).toBe("settled");

		const secondSink = makeSink();
		await driver.sendPrompt("second", undefined, secondSink as unknown as AgentEventSink);
		expect(secondSink.onTurnComplete).toHaveBeenCalledTimes(1);
		expect(secondSink.onError).not.toHaveBeenCalled();
	});

	/**
	 * 「停止」必须在**起进程之前**就生效。等上一轮关闭、解析/自动安装适配器都可能要几秒到几分钟，
	 * 这段时间里 `active` 还没登记，旧实现直接 return，于是用户点了停止、引擎照跑工具。
	 */
	it("解析适配器期间点停止：不起进程、不出文本，下一轮不受影响", async () => {
		class DeferredLaunchDriver extends TestAcpDriver {
			gate?: Promise<void>;
			launchStarted = false;
			protected override async resolveLaunchAsync(cwd: string): Promise<AcpLaunchSpec> {
				this.launchStarted = true;
				if (this.gate) await this.gate;
				return this.resolveLaunch(cwd);
			}
		}

		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
			if (msg.method === "session/new") return { sessionId: "acp-1" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValue(child);

		const driver = new DeferredLaunchDriver(process.cwd());
		let releaseLaunch!: () => void;
		driver.gate = new Promise<void>((resolve) => {
			releaseLaunch = resolve;
		});
		const sink = makeSink();
		const running = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(driver.launchStarted).toBe(true));
		await driver.abort();
		releaseLaunch();
		await running;

		expect(spawnMock).not.toHaveBeenCalled();
		expect(sink.onTextDelta).not.toHaveBeenCalled();
		expect(sink.onTurnComplete).not.toHaveBeenCalled();
		// 这一代没起回合，但必须给一个终态：只等 onTurnComplete/onError 的调用方不能等挂。
		expect(sink.onError).toHaveBeenCalledTimes(1);
		expect(String((sink.onError as any).mock.calls[0][0]?.message)).toContain("stopped before the turn started");

		// 停止只属于被它打断的那一代，不能连坐下一次呈报。
		const nextSink = makeSink();
		await driver.sendPrompt("after stop", undefined, nextSink as unknown as AgentEventSink);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(nextSink.onTurnComplete).toHaveBeenCalledTimes(1);
	});

	/**
	 * ACP 规定 `session/cancel` 是 **notification**（官方 SDK 的 v1 bindings 里就是
	 * `notificationSpec`）。发成 request 时适配器按请求表查不到，只能回 `-32601`——子会话
	 * 取消等于什么都没发出去，停止也只能靠 SIGTERM 兜。
	 */
	it("abort 用 notification 发 session/cancel，不等回执", async () => {
		let promptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
			if (msg.method === "session/new") return { sessionId: "root-1" };
			if (msg.method === "session/prompt") promptId = msg.id;
			return undefined;
		});
		spawnMock.mockReturnValue(child);

		const driver = new TestAcpDriver(process.cwd());
		const running = driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
		await vi.waitFor(() => expect(promptId).toBeDefined());
		await driver.abort();
		await running;

		const cancel = child.messages.filter((m) => m.method === "session/cancel");
		expect(cancel.map((m) => m.params)).toEqual([{ sessionId: "root-1" }]);
		expect(cancel[0].id).toBeUndefined();
	});

	it("声明内联图片上限：大图落盘给路径，不做 base64 直塞", () => {
		// `image` 块是 base64 直塞 JSON-RPC 行；超过模型 API 单图上限的图只能走文件路径。
		expect(new TestAcpDriver(process.cwd()).maxInlineImageBytes).toBe(5 * 1024 * 1024);
	});

	/**
	 * 存量 `sessionId` 失效（适配器升级 / 会话文件被清 / 换机恢复）不能把对话永久打死：
	 * `-32601` 只是其中一种，其余错误同样要回落 `session/new`。
	 */
	it("session/load 失败（非 -32601）回落 session/new，会话自动换到新 id", async () => {
		const methods: string[] = [];
		let created = 0;
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				methods.push(msg.method);
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") {
					created += 1;
					return { sessionId: `acp-${created}` };
				}
				if (msg.method === "session/load") {
					if (msg.params?.sessionId === "acp-gone")
						return { __rpcError: { code: -32000, message: "session not found: acp-gone" } };
					return { sessionId: msg.params?.sessionId };
				}
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			}),
		);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("acp-gone");
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);

		expect(sink.onError).not.toHaveBeenCalled();
		expect(sink.onTurnComplete).toHaveBeenCalledTimes(1);
		expect(methods).toContain("session/load");
		expect(methods).toContain("session/new");
		// 对话必须落到新建出来的引擎会话上，否则下一轮还在拿一个不存在的 id 重试。
		expect(driver.getActiveSessionId()).toBe("acp-1");

		methods.length = 0;
		const nextSink = makeSink();
		await driver.sendPrompt("again", undefined, nextSink as unknown as AgentEventSink);
		expect(nextSink.onError).not.toHaveBeenCalled();
		expect(methods).not.toContain("session/new");
	});

	/**
	 * 「这个二进制没有 load」是二进制级事实：一旦运行期证伪，实时回合与历史重放读同一份记忆，
	 * 不许各自再推一遍，也不许再为它白起一次进程。
	 */
	/**
	 * `agentCapabilities.mcpCapabilities` 是唯一的运行时事实：广告双 false 的适配器会把整份
	 * `mcpServers` 丢掉（`pi-acp` 就是这样），那就变成「看起来配好了、其实不存在」的内部工具桥。
	 * 广告缺省不算拒绝（多数适配器今天不报这一项），按原样传。
	 */
	it("适配器明确广告不支持 MCP 传输时，不往 session/new 塞服务器", async () => {
		const makeChild = (caps?: Record<string, boolean>) =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize")
					return {
						protocolVersion: 1,
						agentCapabilities: { loadSession: true, ...(caps ? { mcpCapabilities: caps } : {}) },
					};
				if (msg.method === "session/new") return { sessionId: "acp-mcp" };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			});
		class McpDriver extends TestAcpDriver {
			protected override getMcpServers() {
				return [{ name: "internal", type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: [] }];
			}
		}
		const sessionParamsOf = (child: ReturnType<typeof makeChild>) =>
			child.messages.find((m) => m.method === "session/new")?.params;

		const denied = makeChild({ http: false, sse: false });
		spawnMock.mockReturnValueOnce(denied);
		await new McpDriver(process.cwd()).sendPrompt("x", undefined, makeSink() as unknown as AgentEventSink);
		expect(sessionParamsOf(denied)?.mcpServers).toEqual([]);

		const silent = makeChild(undefined);
		spawnMock.mockReturnValueOnce(silent);
		await new McpDriver(process.cwd()).sendPrompt("x", undefined, makeSink() as unknown as AgentEventSink);
		expect(sessionParamsOf(silent)?.mcpServers).toHaveLength(1);
	});

	/**
	 * ACP 只在 accept 上读 content，也没有 reason 字段：带附言的驳回走 cancel 就等于把附言丢掉，
	 * 模型只看到「问卷被取消」，连用户是拒绝还是放弃都分不清（#1178）。与 CLI-stdio 路径（#1143）对齐：
	 * 带附言 → accept + 自由文本答案；无附言 → 仍然是 cancel。
	 */
	it("带附言的驳回走 accept + 自由文本答案，无附言仍是 cancel", async () => {
		const schema = {
			properties: {
				q1: {
					type: "string",
					title: "继续吗？",
					oneOf: [
						{ const: "yes", title: "是" },
						{ const: "no", title: "否" },
					],
				},
				q1_custom: { type: "string" },
			},
		};
		const answers: any[] = [
			{ cancelled: true, reason: "先别删这个文件", userNote: true },
			{ cancelled: true, reason: "用户关掉了问卷" },
		];
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "acp-note" };
				// session/prompt 先不返回：等这一轮里的 elicitation 答完再收场。
				return undefined;
			}),
		);

		const run = async (questionId: number) => {
			const spawnsBefore = spawnMock.mock.results.length;
			const sink = makeSink({ onAskUserQuestions: vi.fn(async () => answers.shift()) });
			const driver = new TestAcpDriver(process.cwd());
			const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);
			await vi.waitFor(() => expect(spawnMock.mock.results.length).toBe(spawnsBefore + 1));
			const child = spawnMock.mock.results.at(-1)!.value as ReturnType<typeof makeFakeChild>;
			await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
			child.emitJson({
				id: questionId,
				method: "elicitation/create",
				params: { message: "继续吗？", requestedSchema: schema },
			});
			await vi.waitFor(() => expect(child.messages.some((m) => m.id === questionId && m.result)).toBe(true));
			const reply = child.messages.find((m) => m.id === questionId)!.result;
			child.emitJson({
				id: child.messages.find((m) => m.method === "session/prompt")?.id,
				result: { stopReason: "end_turn" },
			});
			await done;
			return reply;
		};

		// 有附言：accept，附言落在自由文本字段（适配器会把它折叠回 answers，模型可见）。
		expect(await run(7001)).toEqual({
			action: "accept",
			content: { q1_custom: "[User dismissed with note] 先别删这个文件" },
		});
		// 没有附言：一个字都不该假装成答案。
		expect(await run(7002)).toEqual({ action: "cancel" });

		// 异步 elicitation 走的是跟进 prompt，文案同源。
		const [question] = questionsFromAcpElicitation(schema, "继续吗？");
		expect(acpUserNote({ cancelled: true, reason: "x", userNote: true })).toBe("[User dismissed with note] x");
		expect(acpUserNote({ cancelled: true, reason: "x" })).toBe("");
		expect(
			formatAcpQuestionAnswersText([question], { cancelled: true, reason: "先别删这个文件", userNote: true }),
		).toBe("> 继续吗？\n\n[User dismissed with note] 先别删这个文件");
	});

	it("宿主自管的斜杠命令由单源名单裁定：适配器广告的 /plan 也不能绕过", async () => {
		// 名单曾分两份抄写，`plan` 只在 CLI 那份里 → ACP 这边会把 plan 模式当成一句 prompt 转给引擎。
		class SlashDriver extends TestAcpDriver {
			protected override getDefaultNativeSlashCommands() {
				return [{ name: "plan" }, { name: "my-cmd" }];
			}
		}
		const driver = new SlashDriver(process.cwd());
		expect((await driver.getSlashCommands()).map((cmd) => cmd.name)).toEqual(["my-cmd"]);
		expect(driver.handlesNativeSlashCommand("plan")).toBe(false);
		expect(driver.handlesNativeSlashCommand("/plan")).toBe(false);
		expect(driver.handlesNativeSlashCommand("my-cmd")).toBe(true);
	});

	/**
	 * 附录只在引擎会话**没有历史**时才有意义，而这件事要等 load/resume/new 都试完才知道。
	 * 提前按宿主的 `sessionId` 猜的后果：一次失败的 load 就永久丢掉宿主提示词（id 已经被新会话盖掉）。
	 */
	it("系统提示词附录跟着「引擎会话有没有历史」走：降级到 session/new 时必须补发", async () => {
		const prompts: any[] = [];
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "acp-new" };
				if (msg.method === "session/load") {
					// 存量 id 已失效：对话得落到新会话上。
					if (msg.params?.sessionId === "acp-gone")
						return { __rpcError: { code: -32000, message: "session not found" } };
					return { sessionId: msg.params?.sessionId };
				}
				if (msg.method === "session/prompt") {
					prompts.push(msg.params?.prompt);
					return { stopReason: "end_turn" };
				}
				return undefined;
			}),
		);

		const driver = new TestAcpDriver(process.cwd());
		driver.setSystemPromptAppendix("HOST-GUIDANCE");
		await driver.resumeSession("acp-gone");
		await driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
		expect(JSON.stringify(prompts[0])).toContain("HOST-GUIDANCE");

		// 下一轮接续的是刚刚建出来的会话（load 成功）：不再重复注入。
		await driver.sendPrompt("again", undefined, makeSink() as unknown as AgentEventSink);
		expect(driver.getActiveSessionId()).toBe("acp-new");
		expect(JSON.stringify(prompts[1])).not.toContain("HOST-GUIDANCE");
	});

	it("适配器广告会话级系统提示词时，提示词走 systemPrompt.append，不再拼进用户消息", async () => {
		const sessionNewParams: any[] = [];
		const loadParams: any[] = [];
		const prompts: any[] = [];
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") {
					// ACP v1：`sessionCapabilities.systemPrompt` 存在即支持 append（`mode` 只列额外模式）。
					return {
						protocolVersion: 1,
						agentCapabilities: {
							loadSession: true,
							sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
						},
					};
				}
				if (msg.method === "session/new") {
					sessionNewParams.push(msg.params);
					return { sessionId: "sys-1" };
				}
				if (msg.method === "session/load") {
					loadParams.push(msg.params);
					return { sessionId: msg.params?.sessionId };
				}
				if (msg.method === "session/prompt") {
					prompts.push(msg.params?.prompt);
					return { stopReason: "end_turn" };
				}
				return undefined;
			}),
		);
		const driver = new TestAcpDriver(process.cwd());
		driver.setSystemPromptAppendix("HOST-GUIDANCE");
		await driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
		expect(sessionNewParams[0].systemPrompt).toEqual({
			mode: "append",
			content: [{ type: "text", text: "HOST-GUIDANCE" }],
		});
		expect(JSON.stringify(prompts[0])).not.toContain("HOST-GUIDANCE");

		// 第二轮复用同一代：不重开会话，系统提示词也没被拼进用户消息（它已经在会话里）。
		await driver.sendPrompt("again", undefined, makeSink() as unknown as AgentEventSink);
		expect(sessionNewParams).toHaveLength(1);
		expect(loadParams).toHaveLength(0);
		expect(JSON.stringify(prompts[1])).not.toContain("HOST-GUIDANCE");
	});

	it("session/new 不返回 sessionId 时报协议错，不拿上一代的 id 去发 prompt", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
			if (msg.method === "session/new") return {};
			return undefined;
		});
		spawnMock.mockReturnValue(child);
		const sink = makeSink();
		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("stale-session");
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		expect(sink.onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("no sessionId") }),
		);
		expect(child.messages.some((m: any) => m.method === "session/prompt")).toBe(false);
	});

	/**
	 * 起进程必须先占住这一代连接。反过来的话，在 `resolveLaunchAsync`（可能是 180s 的自动安装）
	 * 窗口里历史重放把槽拿走，`beginOpen()` 就在 `spawn` 之后抱错，子进程没人收。
	 */
	it("解析适配器窗口内被历史重放抢先：新回合不再起进程，直接报已在运行", async () => {
		class GatedDriver extends TestAcpDriver {
			gateFirst: Promise<void> = Promise.resolve();
			private launches = 0;
			protected override async resolveLaunchAsync(cwd: string) {
				this.launches += 1;
				// 只卡住第一个（那一轮），重放走正常路径先去占槽。
				if (this.launches === 1) await this.gateFirst;
				return this.resolveLaunch(cwd);
			}
		}

		const driver = new GatedDriver(process.cwd());
		let release!: () => void;
		driver.gateFirst = new Promise<void>((resolve) => {
			release = resolve;
		});
		const turn = driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
		await Promise.resolve();
		expect(spawnMock).not.toHaveBeenCalled();

		// 重放先占槽，并停在 initialize 上（永不回复），保持“正在使用”的状态。
		spawnMock.mockReturnValue(makeFakeChild(() => undefined));
		const replay = driver.replaySession("acp-1", makeSink() as unknown as AgentEventSink);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(spawnMock.mock.calls.length).toBe(1);

		release();
		await expect(turn).rejects.toThrow(/already running/);
		// 只应有重放那一个进程。
		expect(spawnMock.mock.calls.length).toBe(1);

		await driver.dispose();
		await expect(replay).resolves.toBe(false);
	}, 10_000);

	/**
	 * 回合在跑时不做引擎侧分叉：那会在同一个会话文件上并行起第二个适配器进程。
	 * 返回 "" 就回落到宿主侧的上下文重建分叉。
	 */
	it("回合在跑时不物理分叉，回落上下文重建", async () => {
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "acp-1" };
				// `session/prompt` 永不返回：回合一直在跑。
				return undefined;
			}),
		);
		const driver = new TestAcpDriver(process.cwd());
		const turn = driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const spawnsDuringTurn = spawnMock.mock.calls.length;

		expect(await driver.forkSession("acp-1")).toBe("");
		expect(spawnMock.mock.calls.length).toBe(spawnsDuringTurn);

		await driver.dispose();
		await expect(turn).resolves.toBeUndefined();
	}, 10_000);

	/**
	 * 「这个二进制没有 load」是二进制级事实：一旦运行期证伪，实时回合与历史重放读同一份记忆，
	 * 不许各自再推一遍，也不许再为它白起一次进程。
	 */
	it("load 方法不存在（-32601）后，后续回合与重放都不再试", async () => {
		spawnMock.mockImplementation(() =>
			makeFakeChild((msg) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: "acp-1" };
				if (msg.method === "session/load") return { __rpcError: { code: -32601, message: "method not found" } };
				if (msg.method === "session/prompt") return { stopReason: "end_turn" };
				return undefined;
			}),
		);

		const driver = new TestAcpDriver(process.cwd());
		await driver.resumeSession("acp-1");
		await driver.sendPrompt("first", undefined, makeSink() as unknown as AgentEventSink);
		const spawnsAfterFirstTurn = spawnMock.mock.calls.length;

		const messages: any[] = [];
		const child = makeFakeChild((msg) => {
			messages.push(msg);
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-2" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink();
		await driver.sendPrompt("second", undefined, sink as unknown as AgentEventSink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(messages.some((m) => m.method === "session/load")).toBe(false);

		// 重放同样不该为一个已证伪的方法再起一次进程。
		const spawnsBeforeReplay = spawnMock.mock.calls.length;
		expect(await driver.replaySession("acp-2", makeSink() as unknown as AgentEventSink)).toBe(false);
		expect(spawnMock.mock.calls.length).toBe(spawnsBeforeReplay);
		expect(spawnsAfterFirstTurn).toBeGreaterThan(0);
	});
});
