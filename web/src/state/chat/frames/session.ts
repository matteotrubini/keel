/**
 * 会话生命周期与流式帧：快照 / 增量 / 工具事件 / 排队与插队 / 计划与目标 / 握手。
 *
 * 逻辑从 `connection.ts` 的巨型 switch **逐行搬来**（行为等价），只把连接期闭包状态改成
 * `FrameContext` 的读写方法。新增一种帧 = 在 `frames/index.ts` 的合并表里出现一行，
 * 不再改连接层那一千行。
 */
import type { FrameHandlerMap } from "./types";
import type { ServerMessage } from "../../../types";
import { setAppGlobals } from "../../../app-globals";
import { receiveCompactedMessages } from "../../../compacted-history-state";
import { loadConversationOrderFromServer, recordUserPrompt } from "../../../conversation-order";
import { earlierPageNeedsResync } from "../../../history-window";
import { isMobileRuntime } from "../../../mobile-runtime";
import { handleNativeCliEvent } from "../../../native-cli-events";
import { resolveNewChatResult } from "../../../new-chat-request";
import { settleIntent } from "../../../pending-workspace";
import { resendUnconfirmedAnswers, resetUnconfirmedAnswers } from "../../../question-answer-relay";
import type { ClientMessage } from "../../../types";
export const sessionFrames: FrameHandlerMap = {
	ready: (ctx, msg) => {
		const {
			answeredQuestionsRef,
			bridgeRef,
			chatApi,
			dispatch,
			handshakeLatencyMs,
			requestState,
			retryRef,
			send,
			serverRunIdRef,
			ws,
		} = ctx;
		ctx.setSyncActiveId(undefined);
		ctx.setLastReactActiveId(chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId);
		retryRef.current = 0;
		const mine = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "";
		const autoReload = chatApi.current.chat.settings?.autoReload ?? true;
		if (!isMobileRuntime() && autoReload && msg.buildId && mine && msg.buildId !== mine) {
			const key = `pi-web-ui-reloaded-${msg.buildId}`;
			try {
				if (!sessionStorage.getItem(key)) {
					sessionStorage.setItem(key, "1");
					location.reload();
					return;
				}
			} catch {
				// Sandboxed device portals can deny storage. Finish the current handshake.
			}
		}
		const prevEngine = chatApi.current.chat.engine;
		if (prevEngine && msg.engine && prevEngine !== msg.engine) {
			bridgeRef.current.clear("conversation");
		}
		setAppGlobals({
			engine: msg.engine ?? "pi",
			managed: !!msg.managed,
			tabs: msg.tabs,
			appVersion: msg.appVersion,
			serverVersion: msg.serverVersion,
			service: msg.service,
			...(msg.engineCapabilities ? { engineCapabilities: msg.engineCapabilities } : {}),
			...(msg.engines ? { engines: msg.engines } : {}),
		});
		const initialLatencyMs = ctx.handshakeLatencyMs();
		dispatch({
			type: "ready",
			serverVersion: msg.serverVersion,
			protocolVersion: msg.protocolVersion,
			engine: msg.engine,
			appVersion: msg.appVersion,
			managed: msg.managed,
			tabs: msg.tabs,
			service: msg.service,
			latencyMs: initialLatencyMs,
			engines: msg.engines,
		});
		const runChanged = msg.runId !== undefined && msg.runId !== serverRunIdRef.current;
		if (runChanged || msg.runId === undefined) {
			serverRunIdRef.current = msg.runId ?? null;
			answeredQuestionsRef.current.clear();
			resetUnconfirmedAnswers();
			dispatch({ type: "question", question: null });
		} else {
			dispatch({ type: "question", question: null });
			resendUnconfirmedAnswers();
		}
		requestState(ws);
		void loadConversationOrderFromServer();
		ws.send(JSON.stringify({ type: "list_files" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_models" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_commands" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "get_commands" } satisfies ClientMessage));
		if (!msg.managed) {
			ws.send(JSON.stringify({ type: "check_update" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "check_updates_all" } satisfies ClientMessage));
		}
	},
	snapshot: (ctx, msg) => {
		const { chatApi, dispatch, lastDeltaSeqRef, pendingCwdRef, pendingNewChatPromoteRef, syncPendingQuestion } = ctx;
		ctx.setSyncActiveId(msg.state.conversationId);
		// 只作废**这条对话**的 seq 账：多对话并发时，B 的全量帧不该抹掉 A 的缺口检测。
		lastDeltaSeqRef.current.delete(msg.state.conversationId);
		pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
			kind: "snapshot",
			cwd: msg.state.cwd,
		});
		dispatch({ type: "snapshot", state: msg.state });
		const pendingNew = pendingNewChatPromoteRef.current;
		if (pendingNew && msg.state.messages.length === 0) {
			pendingNewChatPromoteRef.current = null;
			const current = chatApi.current.chat;
			recordUserPrompt(
				{ ...msg.state, engine: current.engine },
				current.conversations,
				`new-chat:${msg.state.conversationId}`,
			);
		}
		syncPendingQuestion(msg.state.pendingQuestion, msg.state.conversationId);
	},
	snapshot_delta: (ctx, msg) => {
		const { chatApi, currentActiveId, dispatch, requestState, scheduleResync, syncPendingQuestion, wsRef } = ctx;
		const cur = chatApi.current.chat.state;
		if (!cur) requestState(wsRef.current);
		else if (cur.conversationId !== msg.conversationId || cur.rev !== msg.baseRev) {
			scheduleResync();
		}
		const activeId = ctx.currentActiveId();
		if (activeId && msg.conversationId !== activeId) {
			return;
		}
		dispatch({ type: "snapshot_delta", msg });
		syncPendingQuestion(msg.state.pendingQuestion, activeId || msg.conversationId);
	},
	earlier_messages: (ctx, msg) => {
		const { chatApi, dispatch, scheduleResync } = ctx;
		const ui = chatApi.current.chat.state;
		if (ui?.conversationId !== msg.conversationId) return;
		if (earlierPageNeedsResync(ui, msg)) {
			scheduleResync();
			return;
		}
		dispatch({ type: "earlier_messages", msg });
	},
	tool_delta: (ctx, msg) => {
		const { dispatch, noteDeltaSeq } = ctx;
		noteDeltaSeq(msg.conversationId, msg.seq);
		dispatch({
			type: "tool_delta",
			toolCallId: msg.toolCallId,
			toolName: msg.toolName,
			delta: msg.delta,
			...(msg.mode ? { mode: msg.mode } : {}),
		});
	},
	tool_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "tool_status", status: msg });
	},
	message_delta: (ctx, msg) => {
		const { dispatch, noteDeltaSeq } = ctx;
		noteDeltaSeq(msg.conversationId, msg.seq);
		dispatch({ type: "message_delta", msg });
	},
	subagent_handoff: (ctx, msg) => {},
	prompt_queued: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "prompt_queued", conversationId: msg.conversationId, text: msg.text });
	},
	transition_progress: (ctx, msg) => {
		const { pendingCwdRef } = ctx;
		pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
			kind: "transition",
			transitionKind: msg.kind,
			phase: msg.phase,
			target: msg.target,
		});
		// 进度/终态的表现层写入由 `ops.noteFrame(msg)` 决定（它已经在本轮开头跑过）。
	},
	native_cli_prompt_submitted: (ctx, msg) => {
		const { chatApi } = ctx;
		const current = chatApi.current.chat;
		const conversation = current.conversations.find(
			(c) => c.id === msg.conversationId || c.sessionId === msg.sessionId,
		);
		if (conversation) {
			recordUserPrompt(
				{
					engine: current.engine,
					cwd: conversation.cwd,
					conversationId: conversation.id,
					sessionId: msg.sessionId,
					sessionFile: conversation.sessionFile,
				},
				current.conversations,
				msg.eventId,
			);
		}
	},
	compacted_messages_result: (ctx, msg) => {
		receiveCompactedMessages(msg);
	},
	heartbeat: (ctx, msg) => {
		const { dispatch } = ctx;
		if (msg.hostMetrics || typeof msg.latencyMs === "number") {
			dispatch({
				type: "host_metrics",
				metrics: msg.hostMetrics,
				latencyMs: typeof msg.latencyMs === "number" ? msg.latencyMs : undefined,
			});
		}
	},
	native_cli_event: (ctx, msg) => {
		handleNativeCliEvent(msg);
	},
	goal_status: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "goal_status", status: msg.status });
	},
	plan_updated: (ctx, msg) => {
		const { dispatch } = ctx;
		dispatch({ type: "plan_updated", conversationId: msg.conversationId, plan: msg.plan });
	},
	new_chat_result: (ctx, msg) => {
		resolveNewChatResult(msg);
		// 失败时清进度条归 `ops`（它把 ok:false 当终态帧之一）；这里只管 Promise 回执。
	},
};
