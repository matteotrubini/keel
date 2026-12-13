/**
 * bash 输出的 `head` / `tail` 截断（模型只看首尾几行，别把整段日志灌进上下文）。
 *
 * 从 `server/terminals.ts` 上移到内核：**生产 bash 在 guarded 里**（`adapters/tools/guarded.ts`），
 * 宿主的实现不能被它 import。`head`/`tail` 这两个参数以前只出现在 schema 里、没有任何实现
 * —— 模型照着 description 传了就静默无效。
 *
 * 纯函数，不碰 IO、不抛错。
 */
import { pick, type ServerLang } from "../../i18n.js";

const MAX_HEAD_TAIL_LINES = 5000;

export function applyHeadTail(text: string, head?: number, tail?: number, lang: ServerLang = "en"): string {
	const headN = head && head > 0 ? Math.min(Math.floor(head), MAX_HEAD_TAIL_LINES) : 0;
	const tailN = tail && tail > 0 ? Math.min(Math.floor(tail), MAX_HEAD_TAIL_LINES) : 0;
	let data = text.split("\n");
	let headNote: string | null = null;
	let tailNote: string | null = null;
	if (headN && data.length > headN) {
		const n = data.length - headN;
		headNote = pick(lang, `…（后 ${n} 行已省略）`, `…[${n} lines omitted below]…`, "terminals.headtail.omitted.below", {
			n,
		});
		data = data.slice(0, headN);
	}
	if (tailN && data.length > tailN) {
		const n = data.length - tailN;
		tailNote = pick(lang, `…（前 ${n} 行已省略）`, `…[${n} lines omitted above]…`, "terminals.headtail.omitted.above", {
			n,
		});
		data = data.slice(-tailN);
	}
	const parts: string[] = [];
	if (tailNote) parts.push(tailNote);
	parts.push(...data);
	if (headNote) parts.push(headNote);
	return parts.join("\n");
}
