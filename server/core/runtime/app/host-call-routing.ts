/**
 * 宿主工具回调的归属路由：页面调用与手机操控都发给**这个对话现在的持有者**。
 *
 * 对话转手后 `conv.meta.clientId` 指向新客户端，工具却还在旧运行时里被创建；
 * 两处回调（`pageCall` / `phoneCall`）必须按同一口径找持有者，否则工具会把帧发到
 * 一个已经关掉的连接上。规则只写一次，`engine-sessions` 只递依赖。
 */
import type { Conversation } from "../kernel/conversation/index.js";
import type { PageCallFn } from "../contracts/page.js";
import type { PhoneCallFn } from "../contracts/phone.js";
import type { ClientRuntime } from "./client-runtime.js";

export interface HostCallRouting {
	findRuntime?: (clientId: string) => ClientRuntime | undefined;
	hasClientSocket?: (clientId: string) => boolean;
	fallbackPageCall?: PageCallFn;
	runtime(): ClientRuntime;
}

function ownerRuntime(conv: Conversation, routing: HostCallRouting): ClientRuntime {
	const current = conv.meta.clientId;
	const target = typeof current === "string" && current.length > 0 ? routing.findRuntime?.(current) : undefined;
	return target ?? routing.runtime();
}

export function routePageCall(conv: Conversation, routing: HostCallRouting): PageCallFn {
	return (req, signal) => {
		const target = ownerRuntime(conv, routing);
		if (routing.fallbackPageCall && routing.hasClientSocket && !routing.hasClientSocket(target.clientId)) {
			return routing.fallbackPageCall(req, signal);
		}
		return (
			target.handlers().pageCall?.(req, signal, conv.id) ?? Promise.resolve({ ok: false, error: "pageCall not ready" })
		);
	};
}

export function routePhoneCall(conv: Conversation, routing: HostCallRouting): PhoneCallFn {
	return (req, signal) =>
		ownerRuntime(conv, routing).handlers().phoneCall?.(req, signal, conv.id) ??
		Promise.resolve({ ok: false, error: "phoneCall not ready" });
}
