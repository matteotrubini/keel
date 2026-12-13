import type { ClientId } from "../../contracts/ids.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import type { ConversationRegistry } from "../../kernel/conversation/index.js";
import type { TransportPort } from "../../contracts/ports.js";
import { removeQueuedByIndexOrText } from "../../queue-utils.js";
import { ComposerDraftsStore } from "../../composer-drafts.js";
import type { QueuedPromptAttachment } from "../../protocol-attachments.js";

/** 撤回排队消息要用的会话窄面（实现在 `adapters/sdk/queue-requeue.ts`）。 */
interface QueueSession {
	clearQueue(): { steering: string[]; followUp: string[] };
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
}

export interface ConversationStateOptions {
	clientId: ClientId;
	registry: ConversationRegistry<Conversation>;
	transport: TransportPort;
	/** 草稿落盘（`composer-drafts` 叶子在 keel 里）：缺省按 dataDir 建一份，构造不读盘。 */
	drafts: ComposerDraftsStore;
	/** 出快照 / 推会话帧。 */
	flushSnapshot(): void;
	/** 队列删除由 runtime 统一清空并重投 SDK 队列；缺省沿用本域回退。 */
	removeQueued?(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void>;
	pushSessions?(): void;
	closeSession?(conversationId: string): void;
	/** 对话当前的 SDK 会话（撤回排队消息要动 SDK 里的真队列，#1055）。 */
	sessionOf?(conversationId: string): QueueSession | undefined;
}

export interface ConversationStateHandlers {
	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): Promise<void>;
	saveDraft(sessionId: string, text: string, ts: number, attachments?: QueuedPromptAttachment[]): Promise<void>;
	dismissFinishedSubagents(parentId?: string): Promise<void>;
}

/**
 * 会话状态面的 4 个 handler。
 *
 * 老实现里这些方法都带「目标对话已换代就作废」的守卫：切走的对话不能拿旧引用改队列/草稿。
 * 内核把这条收敛成「按 id 现查注册表」，只要对话还在就改，不在了就发 warning（不静默成功）。
 */
export function createConversationStateHandlers(options: ConversationStateOptions): ConversationStateHandlers {
	const notice = (level: "info" | "warning" | "error", text: string, textEn: string): void => {
		if (options.transport.isClosed()) return;
		options.transport.send({ type: "notice", level, text, textEn });
	};
	return {
		async removeQueued(kind, text, index, id): Promise<void> {
			if (options.removeQueued) {
				await options.removeQueued(kind, text, index, id);
				options.flushSnapshot();
				return;
			}
			const conv = options.registry.activeConv();
			if (!conv) throw new Error("Queue conversation is no longer available");
			const session = options.sessionOf?.(conv.id);
			if (!session) {
				// 没有 SDK 会话就没有真队列：只能摘镜像（并明说，不假装撤成功）。
				conv.queues.remove(kind, { id, text, index });
				options.flushSnapshot();
				return;
			}
			// 与 0.122 同序：清空 SDK 真队列 → 去掉目标项 → 剩下的按原序重新入队。
			const cleared = session.clearQueue();
			const steering = [...cleared.steering];
			const followUp = [...cleared.followUp];
			const target = kind === "steer" ? steering : followUp;
			const kept = removeQueuedByIndexOrText(target, text, index);
			const removed = kept.length !== target.length;
			const keptSteering = kind === "steer" ? kept : steering;
			const keptFollowUp = kind === "followUp" ? kept : followUp;
			try {
				for (const entry of keptSteering) await session.steer(entry);
				for (const entry of keptFollowUp) await session.followUp(entry);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notice("error", `重新入队插队消息失败：${message}`, `Failed to re-queue steering messages: ${message}`);
			}
			if (!removed) {
				notice(
					"info",
					"这条消息已经发出，无法撤回。",
					"This message has already been delivered and can no longer be withdrawn.",
				);
			}
			options.flushSnapshot();
		},

		async saveDraft(sessionId, text, ts, attachments): Promise<void> {
			if (!sessionId) return;
			try {
				await options.drafts.save(sessionId, text, ts, attachments);
			} catch {
				// 老实现同口径：草稿存不下不打断输入，但要明说（否则用户以为存住了）。
				notice(
					"error",
					"草稿保存失败，请保留输入内容并检查磁盘空间和文件权限。",
					"Draft could not be saved. Keep your input and check disk space and file permissions.",
				);
			}
		},

		async dismissFinishedSubagents(parentId?: string): Promise<void> {
			const root = parentId?.trim() ? parentId.trim() : undefined;
			if (root && !options.registry.has(root)) {
				notice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
				return;
			}
			for (const conv of [...options.registry.list()]) {
				if (conv.meta.kind !== "subagent") continue;
				if (root && conv.meta.parentId !== root) continue;
				if (conv.phase !== "idle") continue;
				conv.retire();
				conv.finishRetire();
				options.registry.remove(conv.id);
				options.closeSession?.(conv.id);
			}
			options.pushSessions?.();
			options.flushSnapshot();
		},
	};
}
