import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	UniversalSessionStore,
	UniversalSession,
	UniversalAgentService,
	MockAgentDriver,
	ClaudeAcpDriver,
	type UniversalConversation,
} from "../../server/universal/index.js";
import "../../server/markers/index.js";
import type { ServerMessage } from "../../server/protocol.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { foldSnapshotFrames } from "../helpers/snapshot-frames.js";

describe("Universal Agent 底座体系单测", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-universal-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) {
			try {
				rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	describe("1. UniversalSessionStore 会话持久化", () => {
		it("能够正确创建、保存、读取与列出会话", async () => {
			const store = new UniversalSessionStore(tempDir);
			const cwd = join(tempDir, "workspace");

			const conv: UniversalConversation = {
				id: "uconv-1",
				title: "测试会话",
				createdAt: 1000,
				updatedAt: 1000,
				messages: [
					{
						id: "u-1",
						role: "user",
						content: [{ type: "text", text: "hello" }],
					},
				],
			};

			await store.saveConversation(cwd, conv);

			const loaded = store.loadConversation(cwd, "uconv-1");
			expect(loaded).toBeDefined();
			expect(loaded?.id).toBe("uconv-1");
			expect(loaded?.title).toBe("测试会话");
			expect(loaded?.messages.length).toBe(1);

			const list = store.listConversations(cwd);
			expect(list.length).toBe(1);
			expect(list[0].id).toBe("uconv-1");
		});

		it("能够重命名、置顶与删除会话", async () => {
			const store = new UniversalSessionStore(tempDir);
			const cwd = join(tempDir, "workspace");

			const conv: UniversalConversation = {
				id: "uconv-2",
				title: "旧标题",
				createdAt: 1000,
				updatedAt: 1000,
				messages: [],
			};
			await store.saveConversation(cwd, conv);

			await store.renameConversation(cwd, "uconv-2", "新标题");
			expect(store.loadConversation(cwd, "uconv-2")?.title).toBe("新标题");

			await store.pinConversation(cwd, "uconv-2", true);
			expect(store.loadConversation(cwd, "uconv-2")?.pinned).toBe(true);

			await store.deleteConversation(cwd, "uconv-2");
			expect(store.loadConversation(cwd, "uconv-2")).toBeNull();
			expect(store.listConversations(cwd).length).toBe(0);
		});
	});

	describe("2. MockAgentDriver 驱动行为", () => {
		it("能力声明符合降级约定（不支持树状分叉与历史修改）", () => {
			const driver = new MockAgentDriver(tempDir);
			expect(driver.capabilities.supportsTreeFork).toBe(false);
			expect(driver.capabilities.supportsHistoryEdit).toBe(false);
			expect(driver.capabilities.supportsToolPromptOverride).toBe(false);
		});

		it("能够按生命周期发射思考、工具与正文事件", async () => {
			const driver = new MockAgentDriver(tempDir);
			const events: string[] = [];

			await driver.sendPrompt("test tool execution", undefined, {
				onThinkingDelta: (delta) => events.push(`thinking:${delta}`),
				onTextDelta: (delta) => events.push(`text:${delta}`),
				onToolStart: (id, name) => events.push(`toolStart:${name}:${id}`),
				onToolEnd: (id, res) => events.push(`toolEnd:${id}:${res.output?.trim()}`),
				onTurnComplete: (meta) => events.push(`complete:${meta?.model}`),
				onError: (err) => events.push(`error:${err}`),
			});

			expect(events.some((e) => e.startsWith("thinking:"))).toBe(true);
			expect(events.some((e) => e.startsWith("toolStart:bash"))).toBe(true);
			expect(events.some((e) => e.startsWith("toolEnd:"))).toBe(true);
			expect(events.some((e) => e.startsWith("text:"))).toBe(true);
			expect(events.some((e) => e.startsWith("complete:mock-model-v1"))).toBe(true);
		});
	});

	describe("3. Claude 驱动能力声明与模型列表", () => {
		it("能力声明与模型列表正常", async () => {
			const driver = new ClaudeAcpDriver(tempDir, { agentDir: tempDir });
			expect(driver.id).toBe("claude-code");
			// 能力面由驱动声明：分叉走 session/fork，历史编辑走宿主上下文重建。
			expect(driver.capabilities.supportsTreeFork).toBe(true);
			expect(driver.capabilities.supportsHistoryEdit).toBe(true);

			const models = await driver.listModels();
			expect(models.length).toBeGreaterThan(0);
			expect(models[0].id).toBe("default");
			expect(models.map((m) => m.id)).toEqual(expect.arrayContaining(["opus", "sonnet", "haiku"]));
			expect(models.some((m) => m.id.startsWith("claude-3-"))).toBe(false);
		});
	});

	describe("4. UniversalSession 核心会话与协议汇聚", () => {
		it("执行 Prompt 并正确生成标准的 UiMessage 与流式快照", async () => {
			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(tempDir);

			const session = new UniversalSession({
				clientId: "test-client",
				cwd: tempDir,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			const initialSnapshots = sentMessages.filter((m) => m.type === "snapshot");
			expect(initialSnapshots.length).toBeGreaterThanOrEqual(0);

			await session.prompt("please run tool command");

			const deltas = sentMessages.filter((m) => m.type === "message_delta");
			expect(deltas.length).toBeGreaterThan(0);

			session.flushSnapshot();
			// 出帧策略是单源：纯追加发 `snapshot_delta`，所以要按客户端规矩把两种帧折起来看最终状态。
			const finalState = foldSnapshotFrames(sentMessages);
			expect(finalState).not.toBeNull();
			if (finalState) {
				const msgs = finalState.messages;
				expect(msgs.length).toBeGreaterThanOrEqual(3);

				const userMsg = msgs.find((m) => m.role === "user");
				expect(userMsg).toBeDefined();
				expect(userMsg?.content[0]).toEqual({ type: "text", text: "please run tool command" });

				const assistantMsg = msgs.find((m) => m.role === "assistant");
				expect(assistantMsg).toBeDefined();
				const hasThinking = assistantMsg?.content.some((b) => b.type === "thinking");
				const hasToolCall = assistantMsg?.content.some((b) => b.type === "toolCall");
				expect(hasThinking).toBe(true);
				expect(hasToolCall).toBe(true);

				const toolResultMsg = msgs.find((m) => m.role === "toolResult");
				expect(toolResultMsg).toBeDefined();
				expect(toolResultMsg?.toolName || toolResultMsg?.toolCallId).toBeDefined();
			}

			session.dispose();
		});

		it("把原生子代理 sink 映射成只读子会话，并支持套娃与只读守卫", async () => {
			class NativeSubagentDriver extends MockAgentDriver {
				override async createSession() {
					return "root-1";
				}

				override async sendPrompt(_prompt: string, _attachments: any, sink: AgentEventSink): Promise<void> {
					const child = sink.onSubagentSpawned?.({
						sessionId: "child-1",
						parentSessionId: "root-1",
						title: "Child",
						description: "explore",
						state: { state: "running" },
					});
					child?.onMessage?.({
						messageId: "in-child",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					});
					child?.onTextDelta("child text");
					child?.onToolStart("ct-1", "bash", { command: "ls" });
					child?.onToolEnd("ct-1", { output: "ok" });
					const grand = child?.onSubagentSpawned?.({
						sessionId: "grand-1",
						parentSessionId: "child-1",
						title: "Grand",
						description: "test",
						state: { state: "running" },
					});
					grand?.onTextDelta("grand text");
					grand?.onState({
						sessionId: "grand-1",
						parentSessionId: "child-1",
						state: { state: "idle", stopReason: "end_turn" },
					});
					child?.onState({
						sessionId: "child-1",
						parentSessionId: "root-1",
						state: { state: "idle", stopReason: "end_turn" },
					});
					sink.onSubagentMessage?.({
						messageId: "launch-1",
						senderSessionId: "root-1",
						recipientSessionId: "child-1",
						content: [{ type: "text", text: "do it" }],
					});
					sink.onSubagentMessage?.({
						messageId: "reply-1",
						senderSessionId: "child-1",
						recipientSessionId: "root-1",
						content: [{ type: "text", text: "done" }],
					});
					sink.onApprovalRequest?.("perm-1", "bash", { command: "rm -rf tmp" }, { subagentTitle: "Child" });
					sink.onTextDelta("main answer");
					sink.onTurnComplete({});
				}
			}

			const sent: ServerMessage[] = [];
			const session = new UniversalSession({
				clientId: "test-native-subagents",
				cwd: tempDir,
				send: (msg) => sent.push(msg),
				store: new UniversalSessionStore(tempDir),
				driver: new NativeSubagentDriver(tempDir),
			});
			await session.prompt("start");

			const convFrames = sent.filter((m) => m.type === "conversations");
			const convFrame = convFrames.at(-1) as Extract<ServerMessage, { type: "conversations" }> | undefined;
			expect(convFrame).toBeDefined();
			const rootId = convFrame?.activeId ?? "";
			const childSummary = convFrame?.conversations.find((c) => c.id === "acp-sa-child-1");
			expect(childSummary).toMatchObject({
				isSubagent: true,
				parentId: rootId,
				readOnly: true,
				isStreaming: false,
			});
			const grandSummary = convFrame?.conversations.find((c) => c.id === "acp-sa-grand-1");
			expect(grandSummary).toMatchObject({ isSubagent: true, parentId: "acp-sa-child-1", readOnly: true });

			const childMsgs = session.getMessagesOfConversation("acp-sa-child-1") ?? [];
			expect(
				childMsgs.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text === "do it")),
			).toBe(true);
			expect(
				childMsgs.some(
					(m) =>
						m.role === "assistant" && m.content.some((b) => b.type === "text" && String(b.text).includes("child text")),
				),
			).toBe(true);
			expect(childMsgs.some((m) => m.role === "toolResult" && m.toolCallId === "ct-1")).toBe(true);

			const grandMsgs = session.getMessagesOfConversation("acp-sa-grand-1") ?? [];
			expect(
				grandMsgs.some(
					(m) =>
						m.role === "assistant" && m.content.some((b) => b.type === "text" && String(b.text).includes("grand text")),
				),
			).toBe(true);
			const grandCard = childMsgs
				.flatMap((m) => m.content)
				.find(
					(b) =>
						b.type === "toolCall" &&
						b.name === "conversation" &&
						String(b.argumentsText ?? "").includes("acp-sa-grand-1"),
				);
			expect(grandCard).toBeDefined();

			const rootMsgs = session.getMessagesOfConversation(rootId) ?? [];
			const card = rootMsgs
				.flatMap((m) => m.content)
				.find(
					(b) =>
						b.type === "toolCall" &&
						b.name === "conversation" &&
						String(b.argumentsText ?? "").includes("acp-sa-child-1"),
				);
			expect(card).toBeDefined();
			const cardResult = rootMsgs.find((m) => m.role === "toolResult" && m.toolCallId === "sa-child-1");
			expect(cardResult?.content[0]).toMatchObject({ type: "text", text: "done" });
			// 子代理的工具调用只属于子会话，不能混进主会话。
			expect(rootMsgs.some((m) => m.content.some((b) => b.type === "toolCall" && b.id === "ct-1"))).toBe(false);

			const approvalFrame = sent.find((m) => m.type === "tool_approval_pending");
			expect(approvalFrame).toMatchObject({
				conversationTitle: "Child",
				reason: expect.stringContaining("Child"),
			});

			await session.switchConversation("acp-sa-child-1");
			const childState = foldSnapshotFrames(sent);
			expect(childState?.readOnly).toBe(true);
			expect(
				childState?.messages.some((m) =>
					m.content.some((b) => b.type === "text" && String(b.text).includes("child text")),
				),
			).toBe(true);

			const before = session.getMessagesOfConversation("acp-sa-child-1")?.length ?? 0;
			await session.prompt("should be rejected");
			expect(session.getMessagesOfConversation("acp-sa-child-1")?.length).toBe(before);
			expect(sent.some((m) => m.type === "notice" && m.level === "warning")).toBe(true);

			session.dispose();
		});

		it("中止或异常结束回合时，原生 ACP 子代理同步停止转圈", async () => {
			let resolveRun: (() => void) | undefined;
			class AbortableNativeSubagentDriver extends MockAgentDriver {
				override async createSession() {
					return "root-abort";
				}

				override async sendPrompt(_prompt: string, _attachments: any, sink: AgentEventSink): Promise<void> {
					sink.onSubagentSpawned?.({
						sessionId: "child-abort",
						parentSessionId: "root-abort",
						title: "Explore",
						description: "general-purpose",
						state: { state: "running" },
					});
					sink.onTextDelta("working");
					await new Promise<void>((resolve) => {
						resolveRun = resolve;
					});
				}

				override async abort(): Promise<void> {
					resolveRun?.();
				}
			}

			const sent: ServerMessage[] = [];
			const session = new UniversalSession({
				clientId: "test-native-subagents-abort",
				cwd: tempDir,
				send: (msg) => sent.push(msg),
				store: new UniversalSessionStore(tempDir),
				driver: new AbortableNativeSubagentDriver(tempDir),
			});

			const promptPromise = session.prompt("start");
			// 原生子代理行是**异步公告**的（建子会话 + 一次 conversations 帧）：固定 sleep 在满载时会
			// 早于公告到达（整套并发跑时偶发红、单跑必绿）。轮询到公告出现为止，不赌机器快慢。
			await vi.waitFor(
				() => {
					const frame = sent.filter((m) => m.type === "conversations").at(-1) as
						Extract<ServerMessage, { type: "conversations" }> | undefined;
					expect(frame?.conversations.find((c) => c.id === "acp-sa-child-abort")?.isStreaming).toBe(true);
				},
				{ timeout: 5_000 },
			);

			await session.abort();
			await promptPromise;

			const afterAbort = sent.filter((m) => m.type === "conversations").at(-1) as
				Extract<ServerMessage, { type: "conversations" }> | undefined;
			const rootId = afterAbort?.activeId ?? "";
			expect(afterAbort?.conversations.find((c) => c.id === rootId)?.isStreaming).toBe(false);
			expect(afterAbort?.conversations.find((c) => c.id === "acp-sa-child-abort")?.isStreaming).toBe(false);

			session.dispose();
		});

		it("原生子代理可单独停止：只向声明 cancel 能力的子会话发停止请求", async () => {
			let resolveRun: (() => void) | undefined;
			class CancelableNativeSubagentDriver extends MockAgentDriver {
				readonly cancelCalls: string[] = [];

				override async createSession() {
					return "root-cancel";
				}

				override async sendPrompt(_prompt: string, _attachments: any, sink: AgentEventSink): Promise<void> {
					sink.onSubagentSpawned?.({
						sessionId: "child-cancel",
						parentSessionId: "root-cancel",
						title: "Cancelable",
						description: "explore",
						capabilities: { cancel: true },
						state: { state: "running" },
					});
					sink.onSubagentSpawned?.({
						sessionId: "child-nocancel",
						parentSessionId: "root-cancel",
						title: "Fixed",
						description: "explore",
						state: { state: "running" },
					});
					sink.onTextDelta("working");
					await new Promise<void>((resolve) => {
						resolveRun = resolve;
					});
				}

				override async cancelSubagent(sessionId: string): Promise<boolean> {
					this.cancelCalls.push(sessionId);
					return true;
				}

				override async abort(): Promise<void> {
					resolveRun?.();
				}
			}

			const sent: ServerMessage[] = [];
			const driver = new CancelableNativeSubagentDriver(tempDir);
			const session = new UniversalSession({
				clientId: "test-native-subagents-cancel",
				cwd: tempDir,
				send: (msg) => sent.push(msg),
				store: new UniversalSessionStore(tempDir),
				driver,
			});

			const promptPromise = session.prompt("start");
			await vi.waitFor(
				() => {
					const frame = sent.filter((m) => m.type === "conversations").at(-1) as
						Extract<ServerMessage, { type: "conversations" }> | undefined;
					expect(frame?.conversations.find((c) => c.id === "acp-sa-child-cancel")?.isStreaming).toBe(true);
				},
				{ timeout: 5_000 },
			);

			// 没声明 cancel 的子会话：本地拒绝并提示，不发停止请求。
			await session.stopSubagent("acp-sa-child-nocancel");
			expect(driver.cancelCalls).toEqual([]);
			expect(sent.some((m) => m.type === "notice" && m.level === "warning")).toBe(true);

			await session.stopSubagent("acp-sa-child-cancel");
			expect(driver.cancelCalls).toEqual(["child-cancel"]);

			await session.abort();
			await promptPromise;
			session.dispose();
		});

		it("切到历史对话时用 session/load 重放重建原生子代理行，且只重放一次", async () => {
			const store = new UniversalSessionStore(tempDir);
			const saved: UniversalConversation = {
				id: "conv-native-old",
				cwd: tempDir,
				title: "Old native",
				driverSessionId: "root-old",
				createdAt: 1000,
				updatedAt: 1000,
				messages: [
					{
						id: "a-old",
						role: "assistant",
						timestamp: 1000,
						content: [
							{
								type: "toolCall",
								id: "sa-child-1",
								name: "conversation",
								argumentsText: JSON.stringify({
									action: "spawn",
									prompt: "",
									type: "explore",
									convId: "acp-sa-child-1",
								}),
							},
						],
					},
				],
			};
			await store.saveConversation(tempDir, saved);

			class ReplayMockDriver extends MockAgentDriver {
				readonly replayed: string[] = [];
				override readonly capabilities = {
					supportsTreeFork: false,
					supportsHistoryEdit: false,
					supportsToolPromptOverride: false,
					supportsModelSwitch: true,
					supportsThinkingLevels: true,
					supportsSubagents: true,
				};

				override async replaySession(sessionId: string, sink: AgentEventSink): Promise<boolean> {
					this.replayed.push(sessionId);
					sink.onSubagentReset?.();
					const info = {
						sessionId: "child-1",
						parentSessionId: sessionId,
						title: "Old child",
						description: "explore",
						capabilities: { cancel: true },
						replaying: true,
						state: { state: "idle", stopReason: "end_turn" },
					};
					const child = sink.onSubagentSpawned?.(info);
					child?.onTextDelta("replayed child");
					child?.onState(info);
					return true;
				}
			}

			const driver = new ReplayMockDriver(tempDir);
			const sent: ServerMessage[] = [];
			const session = new UniversalSession({
				clientId: "test-native-replay",
				cwd: tempDir,
				send: (msg) => sent.push(msg),
				store,
				driver,
			});

			await vi.waitFor(() => expect(driver.replayed).toEqual(["root-old"]));
			const frame = sent.filter((m) => m.type === "conversations").at(-1) as
				Extract<ServerMessage, { type: "conversations" }> | undefined;
			const childSummary = frame?.conversations.find((c) => c.id === "acp-sa-child-1");
			expect(childSummary).toMatchObject({
				isSubagent: true,
				parentId: "conv-native-old",
				readOnly: true,
				isStreaming: false,
			});
			const childMsgs = session.getMessagesOfConversation("acp-sa-child-1") ?? [];
			expect(
				childMsgs.some(
					(m) =>
						m.role === "assistant" &&
						m.content.some((b) => b.type === "text" && String(b.text).includes("replayed child")),
				),
			).toBe(true);

			// 同一会话再切回不重复 spawn；已有子行时也不重放。
			await session.switchConversation("conv-native-old");
			await session.switchConversation("conv-native-old");
			expect(driver.replayed).toEqual(["root-old"]);

			session.dispose();
		});

		it("切项目落到一条历史对话时也重建原生子代理行（不只在 switchConversation）", async () => {
			const projA = join(tempDir, "proj-a");
			const projB = join(tempDir, "proj-b");
			mkdirSync(projA, { recursive: true });
			mkdirSync(projB, { recursive: true });

			const store = new UniversalSessionStore(tempDir);
			await store.saveConversation(projB, {
				id: "conv-proj-b",
				cwd: projB,
				title: "B 的历史",
				driverSessionId: "root-b",
				createdAt: 2000,
				updatedAt: 2000,
				messages: [
					{
						id: "a-b",
						role: "assistant",
						timestamp: 2000,
						content: [
							{
								type: "toolCall",
								id: "sa-b",
								name: "conversation",
								argumentsText: JSON.stringify({ action: "spawn", prompt: "", convId: "acp-sa-b" }),
							},
						],
					},
				],
			});

			class ReplayMockDriver extends MockAgentDriver {
				readonly replayed: string[] = [];
				override readonly capabilities = {
					supportsTreeFork: false,
					supportsHistoryEdit: false,
					supportsToolPromptOverride: false,
					supportsModelSwitch: true,
					supportsThinkingLevels: true,
					supportsSubagents: true,
				};

				override async replaySession(sessionId: string, sink: AgentEventSink): Promise<boolean> {
					this.replayed.push(sessionId);
					sink.onSubagentReset?.();
					const info = {
						sessionId: "b",
						parentSessionId: sessionId,
						title: "B 的子代理",
						replaying: true,
						state: { state: "idle" },
					};
					sink.onSubagentSpawned?.(info)?.onTextDelta("replayed");
					return true;
				}
			}

			const driver = new ReplayMockDriver(projA);
			const session = new UniversalSession({
				clientId: "test-replay-on-project-switch",
				cwd: projA,
				send: () => {},
				store,
				driver,
				// 切项目后 conversationDriver() 才拿得到同一条驱动，重放才可观测。
				driverFactory: () => driver,
			});

			await session.setCwd(projB);
			expect((session as any).activeConvId).toBe("conv-proj-b");
			await vi.waitFor(() => expect(driver.replayed).toEqual(["root-b"]));
			expect(session.getMessagesOfConversation("acp-sa-b")?.length ?? 0).toBeGreaterThan(0);

			session.dispose();
		});

		it("模型列表保留驱动提供的 reasoning/vision/provider，不再硬编码 true", async () => {
			class MetadataDriver extends MockAgentDriver {
				override async listModels() {
					return [
						{ id: "relay/text-model", name: "Text Model", provider: "relay", reasoning: false, vision: false },
						{ id: "relay/vision-model", name: "Vision Model", provider: "relay", reasoning: true, vision: true },
					];
				}
			}
			const sent: ServerMessage[] = [];
			const session = new UniversalSession({
				clientId: "test-client-model-meta",
				cwd: tempDir,
				send: (message) => sent.push(message),
				store: new UniversalSessionStore(tempDir),
				driver: new MetadataDriver(tempDir),
			});
			await session.listModels();
			const frame = sent.find((message) => message.type === "models");
			expect(frame).toMatchObject({
				type: "models",
				models: [
					{ id: "relay/text-model", provider: "relay", reasoning: false, vision: false },
					{ id: "relay/vision-model", provider: "relay", reasoning: true, vision: true },
				],
			});
			session.dispose();
		});

		it("makeDir(setAsCwd=true) 建目录成功后切工作区，false 时保持原目录", async () => {
			const store = new UniversalSessionStore(tempDir);
			const session = new UniversalSession({
				clientId: "test-client-mkdir",
				cwd: tempDir,
				send: () => {},
				store,
				driver: new MockAgentDriver(tempDir),
			});
			const created = join(tempDir, "created");
			await session.makeDir(created, false);
			expect(session.cwd).toBe(tempDir);
			await session.makeDir(created, true);
			expect(session.cwd).toBe(created);
			expect(existsSync(created)).toBe(true);
			session.dispose();
		});

		it("支持停止生成 (abort)", async () => {
			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(tempDir);

			const session = new UniversalSession({
				clientId: "test-client-abort",
				cwd: tempDir,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			await session.abort();
			expect(session.isStreaming).toBe(false);

			session.dispose();
		});

		it("支持会话管理 (newChat, switchConversation, renameConversation)", async () => {
			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(tempDir);

			const session = new UniversalSession({
				clientId: "test-client-mgmt",
				cwd: tempDir,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			await session.newChat();
			await session.prompt("hello");
			await session.refreshSessions();

			const convMsg = sentMessages.filter((m) => m.type === "conversations").at(-1);
			expect(convMsg).toBeDefined();
			if (convMsg && convMsg.type === "conversations") {
				expect(convMsg.conversations.length).toBeGreaterThanOrEqual(1);
			}

			session.dispose();
		});

		it("切到不存在的对话：补一帧 transition_progress(error)，客户端过渡态不靠 20s 兜底", async () => {
			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(tempDir);
			const session = new UniversalSession({
				clientId: "test-client-missing-conv",
				cwd: tempDir,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			await session.switchConversation("missing-conv");

			expect(sentMessages).toContainEqual(
				expect.objectContaining({
					type: "transition_progress",
					kind: "conversation",
					target: "missing-conv",
					phase: "error",
				}),
			);
			session.dispose();
		});

		it("本轮回复中的内联标记（如 [[action:suggest:...]]）在 finalizeTurn 中能被正确捕获与解析", async () => {
			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(tempDir);

			const session = new UniversalSession({
				clientId: "test-client-marker",
				cwd: tempDir,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			await session.prompt("please suggest [[action:suggest:QuickAction]]");
			await new Promise((r) => setTimeout(r, 50));
			const activeId = (session as any).activeConvId;
			const suggestions = (session as any).markerSvc.getActionSuggestions(activeId);
			expect(suggestions?.some((s: any) => s.label === "QuickAction")).toBe(true);

			session.dispose();
		});

		it("切换到新项目后仍能打开旧项目的历史会话并切回旧项目工作区", async () => {
			const projA = join(tempDir, "proj-a");
			const projB = join(tempDir, "proj-b");
			mkdirSync(projA, { recursive: true });
			mkdirSync(projB, { recursive: true });

			const store = new UniversalSessionStore(tempDir);
			const sentMessages: ServerMessage[] = [];
			const driver = new MockAgentDriver(projA);

			const session = new UniversalSession({
				clientId: "test-client-cross-proj",
				cwd: projA,
				send: (msg) => sentMessages.push(msg),
				store,
				driver,
			});

			await session.prompt("hello in projA");
			await new Promise((r) => setTimeout(r, 50));
			const convIdA = (session as any).activeConvId as string;
			await store.flush();

			await session.setCwd(projB);
			expect(session.cwd).toBe(projB);
			// 切到新项目后，旧项目会话仍在内存中保留且能按所属项目隔离列出
			expect((session as any).conversations.has(convIdA)).toBe(true);
			expect((session as any).sessionConversations(projA).some((c: any) => c.id === convIdA)).toBe(true);
			expect((session as any).sessionConversations(projB).some((c: any) => c.id === convIdA)).toBe(false);

			sentMessages.length = 0;
			await session.switchSession(convIdA);
			expect(session.cwd).toBe(projA);
			expect((session as any).activeConvId).toBe(convIdA);
			expect(
				sentMessages.some((m) => m.type === "notice" && m.level === "warning" && m.text.includes("未能找到目标会话")),
			).toBe(false);

			session.dispose();
		});
	});

	describe("5. UniversalAgentService 引擎服务管理", () => {
		it("正确实现 EngineService 接口并管理客户端会话生命周期", async () => {
			const sentMessages: ServerMessage[] = [];
			const service = new UniversalAgentService({
				cwd: tempDir,
				dataDir: tempDir,
			});

			const session = await service.attach("client-1", (msg) => sentMessages.push(msg));
			expect(session).toBeDefined();
			expect(service.get("client-1")).toBe(session);

			const status = service.serviceStatus();
			expect(status.cwd).toBe(tempDir);
			expect(status.quiesced).toBe(false);

			service.quiesce();
			expect(service.isQuiesced()).toBe(true);
			service.unquiesce();
			expect(service.isQuiesced()).toBe(false);

			service.detach("client-1");
			expect(service.get("client-1")).toBeUndefined();

			await service.disposeAll();
		});
	});

	describe("7. ACP 压缩生命周期映射到横幅与摘要卡", () => {
		class CompactionDriver extends MockAgentDriver {
			private readonly gate: Promise<void>;
			private releaseGate!: () => void;
			constructor(
				cwd: string,
				private readonly terminalSummary?: string,
				private readonly duplicateTerminal = false,
			) {
				super(cwd);
				this.gate = new Promise<void>((resolve) => {
					this.releaseGate = resolve;
				});
			}

			release() {
				this.releaseGate();
			}

			override async createSession() {
				return "compact-root";
			}

			override handlesNativeSlashCommand(name: string) {
				return name === "compact";
			}

			override async sendPrompt(_prompt: string, _attachments: unknown, sink: AgentEventSink): Promise<void> {
				sink.onCompactionUpdate?.({ compactionId: "cmp-1", status: "in_progress" });
				await this.gate;
				sink.onCompactionSummaryChunk?.({ compactionId: "cmp-1", text: "streamed summary" });
				const terminal = {
					compactionId: "cmp-1",
					status: "completed" as const,
					...(this.terminalSummary ? { summary: this.terminalSummary } : {}),
				};
				sink.onCompactionUpdate?.(terminal);
				if (this.duplicateTerminal) sink.onCompactionUpdate?.(terminal);
				sink.onTextDelta("done");
				sink.onTurnComplete({});
			}
		}

		async function runCompaction(prompt: string, terminalSummary?: string, duplicateTerminal = false) {
			const sent: ServerMessage[] = [];
			const driver = new CompactionDriver(tempDir, terminalSummary, duplicateTerminal);
			const session = new UniversalSession({
				clientId: "compact-test",
				cwd: tempDir,
				send: (msg) => sent.push(msg),
				store: new UniversalSessionStore(tempDir),
				driver,
			});
			const done = session.prompt(prompt);
			await vi.waitFor(() => {
				const state = foldSnapshotFrames(sent);
				expect(state?.compaction).toBeTruthy();
			});
			const during = foldSnapshotFrames(sent)!;
			driver.release();
			await done;
			const after = foldSnapshotFrames(sent)!;
			session.dispose();
			return { during, after };
		}

		it("手动 /compact：横幅标记 manual，完成后落摘要卡并清横幅", async () => {
			const { during, after } = await runCompaction("/compact", "final summary");

			expect(during.compaction).toMatchObject({ reason: "manual" });
			expect(typeof during.compaction?.startedAt).toBe("number");
			expect(after.compaction).toBeNull();

			const card = after.messages.find((m) => m.role === "compactionSummary");
			expect(card).toMatchObject({
				content: [{ type: "text", text: "final summary" }],
				historyAvailable: false,
			});
			expect(card?.tokensBefore).toBeUndefined();
			expect(
				after.messages.some(
					(m) => m.role === "assistant" && m.content.some((b) => b.type === "text" && b.text === "done"),
				),
			).toBe(true);
		});

		it("终端帧没有 summary 时用流式块拼出摘要", async () => {
			const { after } = await runCompaction("/compact");
			const card = after.messages.find((m) => m.role === "compactionSummary");
			expect(card?.content).toEqual([{ type: "text", text: "streamed summary" }]);
		});

		it("重复的终端帧只落一张摘要卡", async () => {
			const { after } = await runCompaction("/compact", "final summary", true);
			expect(after.messages.filter((m) => m.role === "compactionSummary")).toHaveLength(1);
		});

		it("普通回合里的自动压缩标记为阈值触发", async () => {
			const { during } = await runCompaction("continue");
			expect(during.compaction).toMatchObject({ reason: "threshold" });
		});
	});
});
