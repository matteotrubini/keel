/**
 * 每轮请求前的尾部提醒（`context` 钩子）：宿主给一段话，这里把它作为**最后一条 system 消息**追加进
 * 本次请求。
 *
 * 为什么是这个形状：
 * - **不进系统提示词**：系统提示词在请求头，改一个字就把整段前缀缓存作废；认领表随时在变，
 *   不能拿它去撞缓存。追加在尾部时前面的消息前缀逐字不变，缓存照旧命中。
 * - **不进转录**：`context` 钩子拿到的是这一轮的投影，返回的列表只作用于本次请求，不落盘、
 *   不产生「凭空多出来的历史消息」。宿主每轮现算，过期信息自然消失。
 * - **缺省 = 一个字节都不动**：没有端口就不挂扩展（`openTurnSession` 只在该给端口时才注册）；
 *   端口返回空串 = 这一轮不追加。
 *
 * 口径与 `prompt-render.ts`（`before_agent_start` 换整份提示词）互补：那条管「这一版是谁」，
 * 这条管「此刻项目里发生了什么事」。
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export type RequestReminder = (input: { messages: readonly unknown[] }) => string | undefined;

export const REQUEST_REMINDER_EXTENSION_NAME = "keel-request-reminder";

export function createRequestReminderExtension(reminder: () => RequestReminder | undefined): InlineExtension {
	return {
		name: REQUEST_REMINDER_EXTENSION_NAME,
		hidden: true,
		factory: (pi) => {
			pi.on("context", (event) => {
				let text: string | undefined;
				try {
					text = reminder()?.({ messages: event.messages });
				} catch {
					// 提醒是锦上添花：它坏了不许把这一轮拖下水（宁可少一段话，也不能中断请求）。
					text = undefined;
				}
				const trimmed = typeof text === "string" ? text.trim() : "";
				if (!trimmed) return undefined;
				return { messages: [...event.messages, { role: "system" as const, content: trimmed, timestamp: Date.now() }] };
			});
		},
	};
}
