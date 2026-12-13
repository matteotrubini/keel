/**
 * 手机操控面（宿主能力）的窄面：一次 `phone_request` 的请求 / 回包。
 *
 * 字段与 `phone_request` 帧的载荷一致（去掉内核自己发的 `id`）。挂起表在宿主
 * （pi 走 `domains/ui-bridge`，universal/dsh 走各自会话的 `pendingPhoneCalls`），
 * 工具定义归宿主 `server/phone-tool.ts`，内核只负责把「发起端」交给工具。
 */
export interface PhoneCallRequest {
	op: string;
	args?: Record<string, unknown>;
	timeoutMs: number;
}

export type PhoneCallResult = { ok: true; result?: unknown } | { ok: false; error: string };

export type PhoneCallFn = (
	req: PhoneCallRequest,
	signal: { aborted?: boolean },
	conversationId?: string,
) => Promise<PhoneCallResult>;
