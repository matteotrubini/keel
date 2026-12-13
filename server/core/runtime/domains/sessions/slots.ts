import { basename } from "node:path";
import { getMaxOpenConversations } from "../../agent-formatters.js";
import type { Conversation, ConversationRegistry } from "../../kernel/conversation/index.js";
import { normalizePathKey } from "../../projects-schema.js";
import type { RebindFrames, RebindNotice, RebindSessions } from "./rebind.js";
import { retainFactsOf, type RetainEnv } from "./retain.js";

/** 空闲对话进入 LRU 自动收起的最小冷却期（2 分钟），避免误切后刚写过的对话立刻被收起。 */
export const EVICT_MIN_IDLE_MS = 2 * 60_000;

export interface SlotEnv extends RetainEnv {
	now?(): number;
}

export interface MakeRoomContext {
	registry: ConversationRegistry<Conversation>;
	sessions: Pick<RebindSessions, "close">;
	frames?: Pick<RebindFrames, "pushConversations">;
	notice?: RebindNotice;
	env?: SlotEnv;
	creatingCount?: (cwd: string) => number;
}

export function maxOpenConversationsNotice(max = getMaxOpenConversations()): {
	text: string;
	textEn: string;
} {
	return {
		text: `该项目打开的对话已达上限（${max} 个，可通过 KEEL_MAX_OPEN_CONVERSATIONS 调整）。请先关闭不再需要的对话，再新建或切换。`,
		textEn: `Open conversations for this project reached the limit (${max}; configurable via KEEL_MAX_OPEN_CONVERSATIONS). Close an unused conversation before opening another.`,
	};
}

export class MaxOpenConversationsError extends Error {
	readonly text: string;
	readonly textEn: string;

	constructor(max = getMaxOpenConversations()) {
		const msg = maxOpenConversationsNotice(max);
		super(msg.text);
		this.name = "MaxOpenConversationsError";
		this.text = msg.text;
		this.textEn = msg.textEn;
	}
}

/** 是否占用项目自动管理的驻留名额（钉住、子代理、临时对话与已退役对话不计入）。 */
export function isSlotConversation(conv: Conversation, isPinned?: (conv: Conversation) => boolean): boolean {
	if (conv.phase === "retired") return false;
	if (conv.meta.kind === "subagent" || conv.ephemeral) return false;
	if (isPinned?.(conv)) return false;
	return true;
}

/** 统计指定项目当前占用的自动管理驻留对话数。 */
export function countOpenConversations(
	registry: ConversationRegistry<Conversation>,
	cwd: string,
	isPinned?: (conv: Conversation) => boolean,
): number {
	const cwdKey = normalizePathKey(cwd);
	let open = 0;
	for (const conv of registry.list()) {
		if (normalizePathKey(conv.meta.cwd) !== cwdKey) continue;
		if (isSlotConversation(conv, isPinned)) open++;
	}
	return open;
}

/** 统计指定项目已驻留数与并发创建中的预留名额之和（issue #944）。 */
export function countProjectSlots(
	registry: ConversationRegistry<Conversation>,
	cwd: string,
	isPinned?: (conv: Conversation) => boolean,
	creatingCount = 0,
): number {
	return countOpenConversations(registry, cwd, isPinned) + creatingCount;
}

/** 判定空闲对话是否可被 LRU 自动收起：跳过当前/钉住/流式/压缩/待投递/终端/子代理/后台任务/冷却期内及保留已完成项。 */
export function isEvictableConversation(
	registry: ConversationRegistry<Conversation>,
	conv: Conversation,
	env: SlotEnv = {},
	now = env.now?.() ?? Date.now(),
): boolean {
	if (conv.id === registry.activeId()) return false;
	if (!isSlotConversation(conv, (c) => env.pinned?.(c) === true)) return false;
	if (conv.phase === "retiring" || conv.queues.total() > 0) return false;
	if (env.keepsFinished?.() === true) return false;
	if (now - (conv.meta.lastActiveAt || 0) < EVICT_MIN_IDLE_MS) return false;

	const facts = retainFactsOf(registry, conv, env);
	if (
		facts.nativeCli ||
		facts.pinned ||
		facts.hasLiveChildConversation ||
		facts.reviewing ||
		facts.wizardRunning ||
		facts.promptInFlight ||
		facts.streaming ||
		facts.compacting ||
		(facts.openTerminals ?? 0) > 0 ||
		facts.hasActiveSubagentRun ||
		facts.hasPendingWake ||
		facts.hasRunningBackgroundTask
	) {
		return false;
	}
	return true;
}

function retireEvicted(conversation: Conversation): void {
	if (conversation.phase === "retired") return;
	if (conversation.phase !== "retiring") conversation.retire();
	conversation.finishRetire();
}

/**
 * 为指定项目腾出 `needed` 个驻留对话名额：未超限直接返回 `true`；超限则按 `lastActiveAt` 从旧到新
 * 自动收起空闲对话，仍不足时返回 `false`。
 */
export function makeRoomForConversation(
	ctx: MakeRoomContext,
	cwd: string,
	needed = 1,
	activeWillBeFreed: boolean | (() => boolean) = false,
): boolean {
	const max = getMaxOpenConversations();
	const isPinned = (c: Conversation) => ctx.env?.pinned?.(c) === true;
	const creatingNow = () => ctx.creatingCount?.(cwd) ?? 0;
	if (countProjectSlots(ctx.registry, cwd, isPinned, creatingNow()) + needed <= max) return true;

	const active = ctx.registry.activeConv();
	const freed = typeof activeWillBeFreed === "function" ? activeWillBeFreed() : activeWillBeFreed;
	const cwdKey = normalizePathKey(cwd);
	const activeCredit =
		freed && active && normalizePathKey(active.meta.cwd) === cwdKey && isSlotConversation(active, isPinned) ? 1 : 0;
	const over = () => countProjectSlots(ctx.registry, cwd, isPinned, creatingNow()) + needed - activeCredit > max;
	if (!over()) return true;

	const now = ctx.env?.now?.() ?? Date.now();
	const candidates = ctx.registry
		.list()
		.filter((c) => normalizePathKey(c.meta.cwd) === cwdKey)
		.sort((a, b) => a.meta.lastActiveAt - b.meta.lastActiveAt);

	const evicted: string[] = [];
	for (const conv of candidates) {
		if (!over()) break;
		if (!isEvictableConversation(ctx.registry, conv, ctx.env, now)) continue;
		const label = conv.meta.title || (conv.meta.sessionFile ? basename(conv.meta.sessionFile) : "") || conv.id;
		evicted.push(label);
		retireEvicted(conv);
		ctx.registry.remove(conv.id);
		ctx.sessions.close(conv.id);
	}
	if (evicted.length > 0) {
		const names =
			evicted
				.slice(0, 3)
				.map((name) => `「${name}」`)
				.join("、") + (evicted.length > 3 ? ` 等 ${evicted.length} 个` : "");
		ctx.notice?.(
			"info",
			`运行的对话已达上限（${max} 个），已自动收起较早的对话 ${names}，可在历史对话中重新打开`,
			`Running chats reached the limit (${max}); closed ${evicted.length} earlier chat(s) to make room. Reopen them from history anytime.`,
		);
		ctx.frames?.pushConversations?.();
	}
	return !over();
}
