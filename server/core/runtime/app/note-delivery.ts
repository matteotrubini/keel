/**
 * **结构化旁述**：把一条带 `details` 的 custom 消息落进会话转录。
 *
 * 与「喂一轮」的区别是本质的：这里 `triggerTurn: false` —— 不改对话相位、不起新一轮、
 * 不烧 token，但条目**参与模型上下文**（SDK 的 `custom_message` 在 `buildSessionContext()` 里
 * 会变成一条用户消息），同时 `details` 让前端能把事实读成结构化数据。
 *
 * 后台任务状态（终态 / 进度）走这里：任务面板的「本对话的后台任务」只从转录派生
 * （`web/src/bg-task-registry.ts` 的 `collectBgTasks`），纯文本说明它读不出来，任务会永远停在 running。
 *
 * 引擎不支持（会话没有 `sendCustomMessage`）就如实抛错，由调用方回退成文本旁述 —— 不假装成功。
 */
import type { NoteStructured } from "../contracts/session.js";

export type { NoteStructured };

/**
 * 「这句旁述进去了吗」的回执（`ClientRuntime.deliverNote`）。
 *
 * `state` 直接取 `TurnRunner` 的投递回执语言：`started`（空闲态开了一轮）/ `delivered`（插进正在跑的一轮）/
 * `queued`（压缩门关着，意图已排队）/ `missed`（进不去）。唤醒方只读它，**不要**再从「整轮等多久」猜。
 */
export interface NoteDeliveryReceipt {
	ok: boolean;
	state: "started" | "delivered" | "queued" | "missed";
	error?: string;
}

/** 只要能追加 custom 消息的会话窄面（`TurnCapableSession.sendCustomMessage`）。 */
interface CustomMessageCapable {
	sendCustomMessage?(
		message: { customType: string; content: unknown; display: boolean; details?: unknown },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
}

export async function deliverStructuredNote(
	session: CustomMessageCapable,
	text: string,
	structured: NoteStructured,
): Promise<void> {
	const send = session.sendCustomMessage;
	if (typeof send !== "function") throw new Error("core: this engine cannot append custom messages");
	await send.call(
		session,
		{
			customType: structured.customType,
			content: [{ type: "text", text }],
			display: true,
			...(structured.details === undefined ? {} : { details: structured.details }),
		},
		// 默认旁述不改相位、不起新一轮；`triggerTurn: true` 时空闲起新一轮、流式中插队 steer。
		{ triggerTurn: structured.triggerTurn === true },
	);
}
