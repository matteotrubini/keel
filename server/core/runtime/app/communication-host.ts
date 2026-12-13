/**
 * 跨对话协作（`communicate`）的宿主实现。
 *
 * 队列 / 限额 / 请求环检测 / 收件箱全在 `conversation-communication.ts`（内核单源），这里只回答
 * 四件「只有运行时知道」的事：地址怎么解析、项目边界怎么算、消息投到哪里、请求升级给谁。
 *
 * 投递走 `ClientRuntime.noteConversation()`——**唯一喂轮出口**（`TurnRunner` → `feed` →
 * `session-turns`），绝不直连 `sendUserMessage`/`session.steer`；压缩门关着时返回 `queued`，
 * 消息留在收件箱等对方下一轮 `read`（如实告知「没投进去」，不假装送达）。
 */
import { normalizePathKey } from "../projects-schema.js";
import {
	conversationCommunication,
	formatCommunicationMessage,
	type CommunicationAction,
	type CommunicationArgs,
	type CommunicationEnvelope,
	type CommunicationEndpoint,
	type CommunicationHost,
	type CommunicationRecipient,
	type DeliveryStatus,
} from "../conversation-communication.js";
import type { PendingQuestion, QuestionResult } from "../pending-question.js";
import type { UiQuestion } from "../protocol.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { makeCommunicateTool } from "../adapters/tools/communicate.js";
import type { ClientRuntime } from "./client-runtime.js";

export interface CommunicationHostDeps {
	/** 本客户端的运行时（对话注册表与投递出口都在它身上）。 */
	runtime(): ClientRuntime;
	/** 把问题交给用户（`escalate` 路径）：答案回来即结算那条 pending question。 */
	askUser(conversationId: string, questions: UiQuestion[], signal: AbortSignal): Promise<QuestionResult>;
}

/**
 * 地址对象必须**按对话复用同一份**：内核单例的收件箱 / pending 表都是按 `CommunicationEndpoint`
 * 的对象身份做键的（`Map<endpoint, …>`）。每次现造一个对象 = 同一个对话读不到自己刚收到的消息。
 */
export interface CommunicationHostBundle {
	host: CommunicationHost;
	endpointOf(conv: Conversation): CommunicationEndpoint;
}

export function createCommunicationHost(deps: CommunicationHostDeps): CommunicationHostBundle {
	const endpoints = new Map<string, CommunicationEndpoint>();
	const endpointOf = (conv: Conversation): CommunicationEndpoint => {
		const cached = endpoints.get(conv.id);
		if (cached) return cached;
		const endpoint: CommunicationEndpoint = {
			id: conv.id,
			cwd: conv.meta.cwd,
			...(conv.meta.parentId ? { parentId: conv.meta.parentId } : {}),
		};
		endpoints.set(conv.id, endpoint);
		return endpoint;
	};
	const convOf = (endpoint: CommunicationEndpoint): Conversation | undefined =>
		deps.runtime().registry.get(endpoint.id);

	/** 项目边界：沿父链走到根，用根对话的 cwd（子代理工作树仍属于同一个项目）。 */
	const projectOf = (endpoint: CommunicationEndpoint): string => {
		let conv = convOf(endpoint);
		const seen = new Set<string>();
		while (conv && conv.meta.parentId && !seen.has(conv.id)) {
			seen.add(conv.id);
			const parent = deps.runtime().registry.get(conv.meta.parentId);
			if (!parent) break;
			conv = parent;
		}
		return normalizePathKey(conv?.meta.cwd ?? endpoint.cwd);
	};

	const resolveTarget = (senderId: string, to: string): CommunicationEndpoint | undefined => {
		const target = to.trim();
		if (!target) return undefined;
		const runtime = deps.runtime();
		const sender = runtime.registry.get(senderId);
		const lower = target.toLowerCase();
		if (lower === "self" && sender) return endpointOf(sender);
		if (lower === "parent") {
			const parentId = sender?.meta.parentId;
			const parent = parentId ? runtime.registry.get(parentId) : undefined;
			return parent ? endpointOf(parent) : undefined;
		}
		if (lower === "root") {
			let conv = sender;
			const seen = new Set<string>();
			while (conv?.meta.parentId && !seen.has(conv.id)) {
				seen.add(conv.id);
				conv = runtime.registry.get(conv.meta.parentId) ?? conv;
				if (!conv.meta.parentId) break;
			}
			return conv ? endpointOf(conv) : undefined;
		}
		const direct = runtime.registry.get(target);
		return direct ? endpointOf(direct) : undefined;
	};

	const authorize = (sender: CommunicationEndpoint, target: CommunicationEndpoint): void => {
		const from = convOf(sender);
		const to = convOf(target);
		if (!from || !to) throw new Error("Communication endpoint is no longer available");
		// 项目边界由 `conversation-communication` 用 `projectKey` 先判过一次，这里只补「不能跨 Bot 执行」。
		if ((from.meta.botId ?? "") !== (to.meta.botId ?? ""))
			throw new Error("Communication cannot cross Bot execution boundaries");
	};

	const deliver = async (
		target: CommunicationEndpoint,
		envelope: CommunicationEnvelope,
		signal?: AbortSignal,
		sender?: CommunicationEndpoint,
	): Promise<DeliveryStatus> => {
		if (signal?.aborted) throw new Error("Communication aborted");
		const conv = convOf(target);
		if (!conv) throw new Error("Communication target conversation is gone");
		if (!conv.acceptsTurns) throw new Error("Communication target conversation is gone");
		const source = sender ? convOf(sender) : undefined;
		// 门关着（压缩 / 等回话 / 退役窗口）不是「投递失败」：留在收件箱，对方下一轮 `read` 取。
		if (conv.compaction) return "queued";
		const text = formatCommunicationMessage(envelope, {
			...(source?.meta.title ? { title: source.meta.title } : {}),
			...(source?.meta.kind === "subagent" ? { subagentType: source.meta.kind } : {}),
		});
		await deps.runtime().noteConversation(conv.id, text);
		return "delivered";
	};

	const host: CommunicationHost = {
		projectKey: projectOf,
		address: (endpoint) => endpoint.id,
		resolveTarget,
		authorize,
		listRecipients: (sender) => {
			const out: CommunicationRecipient[] = [];
			const senderProject = projectOf(sender);
			for (const conv of deps.runtime().registry.list()) {
				if (!conv.acceptsTurns) continue;
				try {
					authorize(sender, endpointOf(conv));
					if (projectOf(endpointOf(conv)) !== senderProject) continue;
				} catch {
					continue;
				}
				out.push({ address: conv.id, id: conv.id, title: conv.meta.title });
				if (out.length >= 256) break;
			}
			return out;
		},
		deliver,
		/**
		 * `escalate`：把已经升级的请求交给用户回答。答案原样结算回那条 pending question，
		 * 取消/超时也如实结算（绝不留下永不 settle 的 Promise）。
		 */
		askUser: (sender, question: PendingQuestion, signal) => {
			void (async () => {
				try {
					question.resolve(await deps.askUser(sender.id, question.questions, signal ?? new AbortController().signal));
				} catch {
					question.resolve({ cancelled: true, reason: "User question delivery failed" });
				}
			})();
		},
	};
	return { host, endpointOf };
}

/** 给某条对话造 `communicate` 工具定义（定义归内核适配器，地址由这一支绑定）。 */
export function makeCommunicateToolFor(bundle: CommunicationHostBundle, conv: Conversation): unknown {
	return makeCommunicateTool({
		communicate: (action, args, signal) => communicateFrom(bundle, conv, action, args, signal),
	});
}

/** 一条 `communicate` 调用的薄壳：把内核单例接到当前对话的（稳定）地址上。 */
export function communicateFrom(
	bundle: CommunicationHostBundle,
	conv: Conversation,
	action: CommunicationAction,
	args: CommunicationArgs,
	signal?: AbortSignal,
) {
	return conversationCommunication.communicate(bundle.host, bundle.endpointOf(conv), action, args, signal);
}
