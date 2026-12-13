import type { ClientRuntime } from "./client-runtime.js";
import type { FrameSender } from "./core-engine.js";
import { pickAdoptableOrphan, type OrphanCandidate } from "../orphan-manager.js";
import { isOrphanAdoptionExcludedClientId } from "../client-id-utils.js";
import { isDefaultConversationTitle } from "../conversation-rows.js";
import { conversationHasContent } from "./conversation-content.js";
import type { AskUserWaiter, createApprovalWaiter } from "../domains/interactions/index.js";

function moveMapKey<V>(map: Map<string, V>, from: string, to: string): void {
	const value = map.get(from);
	if (value === undefined) return;
	map.delete(from);
	map.set(to, value);
}

/** 将孤儿运行时连同交互等待方、连接初始帧闭包过户给新接入的 clientId。 */
export function adoptOrphanRuntime(deps: {
	orphan: { oldId: string; runtime: ClientRuntime };
	clientId: string;
	send: FrameSender;
	runtimes: Map<string, ClientRuntime>;
	askWaiters: Map<string, AskUserWaiter>;
	approvalWaiters: Map<string, ReturnType<typeof createApprovalWaiter>>;
	connectFrames: Map<string, () => void>;
	clearOffline: (id: string) => void;
	bindSender: (id: string, send: FrameSender) => void;
	onClientAdopted?: (oldId: string, newId: string) => void;
}): void {
	const { orphan, clientId, send } = deps;
	deps.runtimes.delete(orphan.oldId);
	deps.clearOffline(orphan.oldId);
	moveMapKey(deps.askWaiters, orphan.oldId, clientId);
	moveMapKey(deps.approvalWaiters, orphan.oldId, clientId);
	deps.runtimes.set(clientId, orphan.runtime);
	orphan.runtime.updateClientId(clientId);
	deps.onClientAdopted?.(orphan.oldId, clientId);
	deps.bindSender(clientId, send);
	moveMapKey(deps.connectFrames, orphan.oldId, clientId);
	send({
		type: "notice",
		level: "info",
		text: "已恢复你关闭浏览器前的工作会话（连同未完成的后台任务）。",
		textEn: "Restored your session from before you closed the browser (including unfinished background tasks).",
	});
	deps.connectFrames.get(clientId)?.();
	orphan.runtime.publisher.flush({ forceFull: true });
}

/**
 * 寻找可认领的孤儿子进程（所有活连接断开、且留有 streaming 或已列出会话的客户端）。
 * 选号规则唯一单源在 `orphan-manager.ts` 的 `pickAdoptableOrphan()`。
 */
export function findAdoptableOrphan(
	runtimes: ReadonlyMap<string, ClientRuntime>,
	sockets: ReadonlyMap<string, Set<FrameSender>>,
	excludeClientId: string,
): { oldId: string; runtime: ClientRuntime } | null {
	const cands: OrphanCandidate[] = [];
	for (const [id, runtime] of runtimes) {
		if (id === excludeClientId) continue;
		const pseudo = isOrphanAdoptionExcludedClientId(id);
		const live = (sockets.get(id)?.size ?? 0) > 0;
		let streaming = 0;
		let adoptable = false;
		let activity = 0;
		if (!pseudo && !live) {
			for (const conv of runtime.registry.list()) {
				if (conv.phase === "running") streaming++;
				if (conv.meta.kind !== "subagent") {
					// 有内容才值得认领：空白新对话也带着 `sessionFile`（开会话就落盘 model_change），
					// 拿它当「有工作会话要恢复」会让新页面抢回一个空壳并弹一句假的「已恢复」提示。
					if (
						conv.phase === "running" ||
						!isDefaultConversationTitle(conv.meta.title) ||
						conversationHasContent(runtime.sessions, conv)
					) {
						adoptable = true;
					}
				}
				activity = Math.max(activity, conv.meta.lastActiveAt || 0);
			}
		}
		cands.push({ id, live, pseudo, streaming, adoptable, activity });
	}
	const picked = pickAdoptableOrphan(cands);
	if (!picked) return null;
	const orphanRuntime = runtimes.get(picked);
	return orphanRuntime ? { oldId: picked, runtime: orphanRuntime } : null;
}
