/**
 * 「终端接管 bash」在内核侧的**一行接线**：把会话上下文交给宿主工厂
 * （`contracts/terminal-bash.ts` 的 `TerminalBashFactory`）。
 *
 * 为什么单独成文件：`engine-sessions.ts` 卡在 600 行预算上（守卫
 * `tests/unit/core-boundaries.test.ts`），而这段接线本身与「建工具」无关。
 *
 * 中止句柄表按对话复用一份：工具每次重建都拿同一张表，宿主 `abortBash` 才停得掉。
 */
import type { ServerLang } from "../i18n.js";
import type { NoteStructured } from "../contracts/session.js";
import type { TerminalBashTool } from "../contracts/terminal-bash.js";
import type { HostFaces } from "./host-faces.js";

/**
 * 接线只需要这四个成员（`EngineSessionDeps` 结构上就满足它）：
 * 宿主面、客户端身份、语言、唯一喂轮出口。
 */
export interface TerminalBashWiringDeps {
	getFaces(): HostFaces;
	clientId: string;
	langOf(clientId: string): string;
	getRuntime(): { noteConversation(conversationId: string, text: string, structured?: NoteStructured): Promise<void> };
}

const killSets = new WeakMap<object, Set<AbortController>>();

function killsFor(conv: object): Set<AbortController> {
	let set = killSets.get(conv);
	if (!set) {
		set = new Set<AbortController>();
		killSets.set(conv, set);
	}
	return set;
}

/** 直接铺进 `createGuardedBuiltinTools(...)` 的选项片段；宿主没接工厂时是空对象。 */
export function terminalBashOption(
	deps: TerminalBashWiringDeps,
	conv: { id: string },
	cwd: string,
): { terminalBash?: () => TerminalBashTool | undefined } {
	const faces = deps.getFaces();
	const factory = faces.terminalBash;
	if (!factory) return {};
	return {
		terminalBash: () =>
			factory({
				clientId: deps.clientId,
				conversationId: conv.id,
				cwd,
				manager: faces.terminalOf?.(conv.id, cwd),
				kills: killsFor(conv),
				lang: () => deps.langOf(deps.clientId) as ServerLang,
				deliverNote: (id, text, structured) => deps.getRuntime().noteConversation(id, text, structured),
			}),
	};
}
