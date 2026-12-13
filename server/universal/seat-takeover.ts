/**
 * 席位（seat）级跨页可见性与过户：universal / durable 这些「每个客户端一个 `UniversalSession`」的引擎共用一份。
 *
 * 为什么需要它：pi 引擎的「另一处」行来自 kernel 的 `ClientRuntime` 注册表，别的引擎没有这层结构，
 * 于是同一个引擎里两个页面开着同一批会话时，彼此**看不见**、也**拿不过来**（谁先点历史谁就成了第二个写者）。
 * 这里把「哪些对话还被别的席位握着」与「把一条对话从原席位搬到本席位」收成一处，
 * 两个引擎服务只管把自己的 `sessions` 表交进来。
 *
 * 过户用「先放手、再接手」两步（`dismissConversation` 只丢内存、保留落盘，`adoptHeldConversation`
 * 从同一份会话存储读回来），任何一刻都只有一个 writer；接不回来就原路退回原席位。
 */
import { isPseudoClientId, isUnattendedClientId } from "../core/runtime/client-id-utils.js";
import { normalizePathKey } from "../client-state.js";
import type { ElsewhereRunning } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import { UniversalSession } from "./universal-session.js";

export interface SeatTakeoverDeps {
	sessions: ReadonlyMap<string, UniversalSession>;
	/** 让所有席位的对话列表重推一次（「另一处」行跟着刷新）。 */
	notifyChanged: (excludeClientId?: string) => void;
}

/**
 * 本引擎里**别的席位**正握着的对话（跨页「另一处」行）。
 *
 * 口径：「握着」= 那是该席位**当前的对话**（prompt 只会往它里面写）、或上面有活回合、或有等回答的问卷。
 * 为什么不看该席位内存里的全部会话：universal 席位的会话表会从共享存储**惰性载入**整份历史
 * （`setCwd` / 历史列表），那些副本没人写，摊进「另一处」会把每个页面都变成一堆幻影行。
 * 本页自己握着同一条（同 id）的不重复出行 —— 与 pi 的 `listExternalRunning` 同口径。
 */
export function listSeatElsewhere(
	sessions: ReadonlyMap<string, UniversalSession>,
	excludeClientId: string,
): ElsewhereRunning[] {
	const self = sessions.get(excludeClientId);
	const selfActiveId = self?.activeConversationId();

	const byId = new Map<string, ElsewhereRunning>();
	for (const [clientId, session] of sessions) {
		if (clientId === excludeClientId) continue;
		if (clientId === "") continue;
		const exposeSubagents = isUnattendedClientId(clientId) || isPseudoClientId(clientId);
		const activeId = session.activeConversationId();
		for (const conv of session.heldConversations()) {
			if (conv.isEphemeral) continue;
			const streaming = session.heldConversationStreaming(conv.id);
			const hasQuestion = session.heldConversationHasQuestion(conv.id);
			if (conv.id !== activeId && !streaming && !hasQuestion) continue;
			const isSubagent = Boolean(conv.isSubagent);
			if (isSubagent && !exposeSubagents && !streaming) continue;
			if (isSubagent && !conv.subagentParentId) continue;
			if (!streaming && !hasQuestion && UniversalSession.isDefaultTitle(conv.title) && conv.messages.length === 0) {
				continue;
			}
			if (conv.id === selfActiveId) continue;
			const questionTitle = session.heldQuestionTitle(conv.id);
			const existing = byId.get(conv.id);
			if (existing) {
				const preferNew = (!existing.isStreaming && streaming) || (!existing.hasQuestion && hasQuestion);
				if (preferNew)
					byId.set(conv.id, { ...existing, ...rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle) });
				continue;
			}
			byId.set(conv.id, rowFor(session, clientId, conv, streaming, hasQuestion, questionTitle));
		}
	}
	return [...byId.values()];
}

function rowFor(
	session: UniversalSession,
	clientId: string,
	conv: UniversalConversation,
	streaming: boolean,
	hasQuestion: boolean,
	questionTitle: string | undefined,
): ElsewhereRunning {
	const isSubagent = Boolean(conv.isSubagent);
	return {
		title: conv.title,
		cwd: conv.cwd ?? session.cwd,
		isStreaming: streaming,
		owner: clientId,
		convId: conv.id,
		independent: true,
		...(isSubagent ? { isSubagent: true, parentId: conv.subagentParentId } : {}),
		...(isPseudoClientId(clientId) ? { pseudo: true as const } : {}),
		...(hasQuestion ? { hasQuestion: true as const } : {}),
		...(questionTitle ? { questionTitle } : {}),
	};
}

/** 这条对话此刻是不是**别的席位**的当前对话（新席位不许默默落上去，否则两个页面同时写同一份）。 */
export function isSeatHeldByOther(
	sessions: ReadonlyMap<string, UniversalSession>,
	clientId: string,
	convId: string,
): boolean {
	for (const [id, session] of sessions) {
		if (id === clientId) continue;
		if (session.activeConversationId() === convId) return true;
	}
	return false;
}

/** 过户时要求「目标席位此刻也在这台引擎上」——由组合根的路由先保证，这里只兜底。 */
export async function takeOverSeatConversation(
	deps: SeatTakeoverDeps,
	targetId: string,
	ownerId: string,
	convId: string,
): Promise<boolean> {
	const target = deps.sessions.get(targetId);
	if (!target) return false;
	const notice = (clientId: string, level: "info" | "warning", text: string, textEn: string): void => {
		deps.sessions.get(clientId)?.emitNotice(level, text, textEn);
	};
	const fail = (text: string, textEn: string): false => {
		notice(targetId, "warning", text, textEn);
		return false;
	};

	if (!ownerId || !convId) {
		return fail("过户目标不明确（缺 owner/id），请重试", "Takeover target unclear (missing owner/id), please retry.");
	}
	if (ownerId === targetId) {
		await target.adoptHeldConversation(convId);
		return true;
	}
	const source = deps.sessions.get(ownerId);
	if (!source) {
		return fail(
			"对方会话已不存在，可从历史对话里直接打开",
			"The source session is gone; reopen it from History instead.",
		);
	}
	const conv = source.heldConversations().find((c) => c.id === convId);
	if (!conv) {
		return fail(
			"对方已经没有这条对话（刚结束或被关闭），左栏稍后自动刷新",
			"That conversation is gone on the other side; the list refreshes shortly.",
		);
	}
	if (conv.isSubagent) {
		return fail(
			"只能过户主对话（子代理随主对话一起搬）",
			"Only main conversations can be taken over (subagents move with their parent).",
		);
	}
	if (conv.isEphemeral) {
		return fail("临时对话不支持过户", "Ephemeral conversations cannot be taken over.");
	}
	const children = source.heldConversations().filter((c) => c.isSubagent && c.subagentParentId === conv.id);
	if (children.some((c) => source.heldConversationStreaming(c.id))) {
		return fail(
			"这条对话的子代理还在跑，等它们结束再过户",
			"Subagents of this conversation are still running; take it over after they finish.",
		);
	}
	if (source.heldConversationStreaming(convId)) {
		return fail(
			"这条对话正在对方那边运行，等这一轮跑完再过户",
			"That conversation is running on the other page; take it over once the turn finishes.",
		);
	}
	if (normalizePathKey(conv.cwd ?? source.cwd) !== normalizePathKey(target.cwd)) {
		return fail(
			`这条对话在另一个项目（${conv.cwd ?? source.cwd}），请先在当前页面切到那个项目再过户`,
			`That conversation belongs to another project (${conv.cwd ?? source.cwd}); switch this page to it first.`,
		);
	}

	const title = conv.title;
	// 先放手再接手：任何一刻只有一个席位的 writer 拿着它。
	await source.dismissConversation(convId, true);
	const adopted = await target.adoptHeldConversation(convId);
	if (!adopted) {
		await source.adoptHeldConversation(convId);
		notice(
			ownerId,
			"info",
			`对方的过户未完成，「${title}」已退回本页，可直接继续。`,
			`The takeover did not complete on the other side — "${title}" is back on this page.`,
		);
		return fail(
			"过户失败，这条对话已退回原页面，可直接重试",
			"Takeover failed — the conversation is back on the source page; retry there.",
		);
	}
	notice(
		ownerId,
		"info",
		`「${title}」已过户到另一处接管，本页不再持有它。`,
		`"${title}" was taken over by another page and is no longer held here.`,
	);
	notice(
		targetId,
		"info",
		`已将「${title}」过户到当前页面，可直接继续查看与操作。`,
		`"${title}" was moved to this page — pick up right where it left off.`,
	);
	deps.notifyChanged();
	return true;
}
