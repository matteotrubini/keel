/**
 * 帧处理器的上下文（`ctx`）：连接层持有的全部可变状态与发送面。
 *
 * 为什么要有它：以前这张「服务端帧 → 域」的对照表是 `connection.ts` 里一个 900 行的 `switch`，
 * 每个 case 直接抓闭包里的 20 个变量——所以**每一种新帧都要改同一个文件**，冲突与体积都贴在那里。
 * 现在每个域在自己的文件里只认这个窄面：
 *
 * - 传输/发送：`ws` / `send` / `requestState` / `reconnect`
 * - 聊天状态：`dispatch` / `chatApi` / `scheduleResync` / `noteDeltaSeq` / `syncPendingQuestion`
 * - 连接期闭包状态：`syncActiveId` / `currentActiveId` / `handshakeLatencyMs`
 * - 各域自己的 ref：`pendingCwdRef` / `pendingNewChatPromoteRef` / `answeredQuestionsRef` / …
 *
 * 纪律：`frames/*` **只做翻译**（帧 → dispatch / 服务回调），不在这里长业务判断；
 * 需要仲裁（谁先谁后、谁说了算）的地方走 `server/core/runtime/scope.ts` 的 `bail` 有序链。
 */
import type { Dispatch, MutableRefObject } from "react";
import type { AppSendContext } from "../../../app-globals";
import type { MessageKey } from "../../../i18n/catalog";
import type { PendingCwd } from "../../../pending-workspace";
import type { QuestionSource } from "../../../pending-question";
import type { makeTerminalBridge } from "../../../terminal-bridge";
import type { ClientMessage, ServerMessage, UiPendingQuestion } from "../../../types";
import type { Action, ChatState } from "../types";

export interface FrameContext {
	/** 这一帧所属的 socket（`ready` 的回执要直接发在它上面）。 */
	ws: WebSocket;
	wsRef: MutableRefObject<WebSocket | null>;
	bridgeRef: MutableRefObject<ReturnType<typeof makeTerminalBridge>>;
	chatApi: MutableRefObject<{ chat: ChatState }>;
	dispatch: Dispatch<Action>;
	send: (msg: ClientMessage, context?: AppSendContext) => boolean;
	t: (key: MessageKey) => string;
	/** 通知自增 id：notice 卡片的稳定 key。 */
	noticeId: MutableRefObject<number>;
	pendingCwdRef: MutableRefObject<PendingCwd>;
	pendingNewChatPromoteRef: MutableRefObject<{ prevConvId?: string } | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	serverRunIdRef: MutableRefObject<string | null>;
	retryRef: MutableRefObject<number>;
	/** 增量帧序号账：断线重连 / 换会话时清空，用于发现漏帧。 */
	lastDeltaSeqRef: MutableRefObject<Map<string, number>>;
	requestState: (ws: WebSocket | null) => void;
	scheduleResync: () => void;
	noteDeltaSeq: (conversationId: string, seq: number) => void;
	syncPendingQuestion: (p: UiPendingQuestion | null | undefined, activeConversationId: string) => void;
	reconnect: () => void;
	/** 握手延迟（`ready` 记录的那一次）；没握手时为 `null`。 */
	handshakeLatencyMs: () => number | null;
	/**
	 * 「已经同步给 React 的活动对话 id」：连接期闭包状态——`ready` 重置、`snapshot` / `conversations` 写入。
	 * 读的时候走 `currentActiveId()`：它会顺带把 React 侧的变化对齐过来。
	 */
	syncActiveId: () => string | undefined;
	setSyncActiveId: (id: string | undefined) => void;
	setLastReactActiveId: (id: string | undefined) => void;
	currentActiveId: () => string | undefined;
}

/** 帧类型 → 处理器。键就是 `ServerMessage["type"]`，漏一个类型编译期就能看出来。 */
export type FrameHandlerMap = {
	[K in ServerMessage["type"]]?: (ctx: FrameContext, msg: Extract<ServerMessage, { type: K }>) => void;
};
