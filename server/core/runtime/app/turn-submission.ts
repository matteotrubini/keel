import type { AttachmentsPort } from "../contracts/attachments.js";
import type { TurnInput, TurnPromptDisposition } from "../contracts/session.js";
import type { TransportPort } from "../contracts/ports.js";
import type { Conversation, ConversationRegistry, QueueKind } from "../kernel/conversation/index.js";
import type { TurnRunner } from "../domains/turns/index.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import { splitQuotedPrompt } from "../text-quote.js";
import { applyPromptAutoTitle } from "./host-frames.js";
import { isCompactionRejection, PromptParking } from "./prompt-parking.js";
import { TurnGatedError, turnGateOf } from "../domains/turns/index.js";
import type { SessionRegistry } from "./session-registry.js";

interface QueueDispositionRecorder {
	onDisposition(disposition: TurnPromptDisposition): void;
	clearPending(): void;
}

function createQueueDispositionRecorder(
	conv: Conversation,
	kind: QueueKind,
	turn: TurnInput,
	changed: () => void,
): QueueDispositionRecorder {
	const entryOpts = {
		...(turn.clientId ? { clientId: turn.clientId } : {}),
		...(turn.queuedImages?.length ? { images: turn.queuedImages } : {}),
		...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
	};
	const pendingToken = conv.queues.registerPending(kind, turn.text, entryOpts);
	let queued: { id: string } | undefined;
	const clearPending = (): void => {
		conv.queues.discardPending(pendingToken);
		if (!queued) return;
		conv.queues.remove(kind, { id: queued.id });
		queued = undefined;
	};
	return {
		onDisposition(disposition) {
			if (disposition === "queued") {
				queued = conv.queues.confirmQueued(kind, turn.text, entryOpts, pendingToken);
			} else {
				clearPending();
			}
			changed();
		},
		clearPending,
	};
}

export interface TurnSubmissionOptions {
	registry: ConversationRegistry<Conversation>;
	sessions?: SessionRegistry;
	turns: TurnRunner;
	publisher: { request(): void };
	transport: TransportPort;
	attachments?: () => AttachmentsPort | undefined;
	turnInFlight: Set<string>;
	isDisposed(): boolean;
	pushConversations(): void;
	createConversation(): Conversation;
	flushConversation(conv: Conversation): void;
	onTurnError?(conversationId: string, error: unknown): void;
}

/** 用户输入的提交面：当前轮、SDK 实际入队回执、智能混合打断与撤回后的队列重建都收在这里。 */
export class TurnSubmission {
	private readonly parking = new PromptParking();
	private readonly interrupting = new Set<string>();

	constructor(private readonly options: TurnSubmissionOptions) {}

	async submit(input: string | TurnInput, queue?: boolean, target?: Conversation): Promise<void> {
		if (this.options.isDisposed()) return;
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		const conv = target ?? this.options.registry.activeConv() ?? this.options.createConversation();
		if (turnGateOf(conv) === "compacting") {
			this.parking.park(conv.id, turn, this.options.transport);
			return;
		}
		this.options.turnInFlight.add(conv.id);
		applyPromptAutoTitle(conv, turn.visibleText ?? turn.text);
		this.options.pushConversations();
		const kind: QueueKind = queue ? "followUp" : "steer";
		let recorder: QueueDispositionRecorder | undefined;
		try {
			const sessions = this.options.sessions;
			if (!sessions) throw new Error("core: session registry is not wired");
			const opened = await sessions.ensure(conv);
			const shouldHybridAbort =
				!queue &&
				conv.phase === "running" &&
				conv.queues.total() === 0 &&
				!this.options.turns.hasActiveTool(conv.id) &&
				!this.interrupting.has(conv.id) &&
				typeof opened.session.abort === "function";
			if (shouldHybridAbort) {
				this.interrupting.add(conv.id);
				try {
					await opened.session.abort!();
					await this.options.turns.whenIdle(conv.id);
				} finally {
					this.interrupting.delete(conv.id);
				}
			}
			recorder = createQueueDispositionRecorder(conv, kind, turn, () => this.request());
			await this.options.turns.start(conv, opened.session, turn, {
				deliverAs: kind,
				onDisposition: recorder.onDisposition,
			});
		} catch (error) {
			recorder?.clearPending();
			if (isCompactionRejection(error) || error instanceof TurnGatedError)
				this.parking.park(conv.id, turn, this.options.transport);
			else if (this.options.onTurnError) this.options.onTurnError(conv.id, error);
			else console.error("[core] turn failed:", error);
		} finally {
			this.options.turnInFlight.delete(conv.id);
			this.options.flushConversation(conv);
		}
	}

	/** 取走本次压缩期攒下的输入并重投；返回是否真的排空了一条（调用方据此决定要不要自动续接）。 */
	async drainParked(conversationId: string): Promise<boolean> {
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) !== "open" || this.options.isDisposed()) return false;
		const input = this.parking.take(conversationId);
		if (!input) return false;
		await this.submit(input, undefined, conv);
		return true;
	}

	/**
	 * 门关时唯一的去处（`TurnRunner.deliver()` 的 `park` 口）：留队，等 `compaction_end` 的排空点重投。
	 * 返回 false = 这条对话已经不收输入（退役 / 已摘），调用方如实报 `missed`。
	 */
	park(conversationId: string, input: string | TurnInput): boolean {
		if (this.options.isDisposed()) return false;
		const conv = this.options.registry.get(conversationId);
		if (!conv || turnGateOf(conv) === "closed") return false;
		const turn = typeof input === "string" ? { text: input, visibleText: input } : input;
		this.parking.park(conversationId, turn, this.options.transport);
		return true;
	}

	async removeQueued(kind: QueueKind, text: string, index?: number, id?: string): Promise<void> {
		const conv = this.options.registry.activeConv();
		if (!conv) throw new Error("Queue conversation is no longer available");
		if (!conv.queues.remove(kind, { id, text, index })) return;
		const opened = this.options.sessions?.get(conv.id);
		if (!opened?.session.clearQueue) {
			this.request();
			return;
		}
		try {
			await this.rewrite(opened.session);
		} finally {
			this.request();
		}
	}

	private request(): void {
		if (!this.options.isDisposed()) this.options.publisher.request();
	}

	private async rewrite(session: Parameters<TurnRunner["start"]>[1]): Promise<void> {
		const conv = this.options.registry.activeConv();
		if (!conv) throw new Error("Queue conversation is no longer available");
		const survivors: Record<QueueKind, QueuedMessageEntry[]> = {
			steer: [...conv.queues.entries("steer")],
			followUp: [...conv.queues.entries("followUp")],
		};
		const clearQueue = session.clearQueue;
		if (!clearQueue) return;
		conv.queues.beginRewrite();
		try {
			clearQueue.call(session);
			conv.queues.replace("steer", survivors.steer);
			conv.queues.replace("followUp", survivors.followUp);
			for (const kind of ["steer", "followUp"] as const) {
				for (const entry of survivors[kind]) {
					const input: TurnInput = {
						text: entry.text,
						visibleText: splitQuotedPrompt(entry.text).text.trim(),
						...(entry.images?.length ? { queuedImages: [...entry.images] } : {}),
						...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
					};
					const images = entry.images?.length
						? await this.options.attachments?.()?.hydrateImages(entry.images, (level, text, textEn) => {
								if (!this.options.transport.isClosed())
									this.options.transport.send({ type: "notice", level, text, textEn });
							})
						: undefined;
					if (images?.length) input.images = images;
					await this.options.turns.start(conv, session, input, { deliverAs: kind });
				}
			}
		} finally {
			conv.queues.endRewrite();
		}
	}
}
