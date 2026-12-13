/**
 * 「终端接管 bash」的**宿主实现**（设置 `terminalBash`）：把内核的 `TerminalBashFactory` 接到
 * `server/terminals.ts` 的真实现上。
 *
 * 为什么需要这一层：内核只认 `contracts/terminal-bash.ts` 的工厂签名（PTY、输出清洗、后台通知
 * 都是宿主知识）。这段接线原本在宿主 `agent-service`，随该文件删除而丢失 —— 于是设置、UI、
 * preset 字段、11 份语言包都还在，**实现却没人调用**（`persist` 也就成了一句空话）。
 *
 * 分工：
 *   · 设置判定（`terminalBash` / 两个毫秒阈值）在这里，每次调用现读（改了即时生效）；
 *   · 后台命令结束的通知措辞在这里（含最后一段输出），投递走内核给的 `deliverNote`；
 *   · 工具本体与守卫、`abortBash` 句柄仍由内核 `guarded` 那层包（不在这里重复）。
 */
import type { TerminalBashFactory } from "./core/runtime/contracts/terminal-bash.js";
import { makeTerminalBashTool, stripAnsi, type TerminalManager } from "./terminals.js";

/** 只取本适配器需要的设置字段（不让调用方传整个 settings 快照类型）。 */
export interface TerminalBashSettings {
	terminalBash?: boolean;
	terminalBashIdleMs?: number;
	terminalBashMaxForegroundMs?: number;
}

const CMD_PREVIEW_MAX = 120;
/** 通知里带的「最后输出」上限（字节）：与老实现同口径，别把整段 scrollback 塞进上下文。 */
const NOTIFY_TAIL_BYTES = 4000;

/** 后台命令结束的系统消息正文（纯函数：措辞可测，不在闭包里藏字符串）。 */
export function terminalBashDoneNote(
	info: { terminalId: string; command: string; exitCode: number | null },
	tail: string,
): string {
	const exitText = info.exitCode === null ? "终端已关闭/命令被中断" : `退出码 ${info.exitCode}`;
	const command = info.command.length > CMD_PREVIEW_MAX ? `${info.command.slice(0, CMD_PREVIEW_MAX)}…` : info.command;
	return (
		`（系统：你之前在终端 ${info.terminalId} 后台运行的命令已结束（${exitText}）：${command}\n` +
		`最后输出：\n${tail.trim() || "（无输出）"}）`
	);
}

export function createCoreTerminalBash(options: {
	getSettings(clientId: string): TerminalBashSettings | undefined;
}): TerminalBashFactory {
	// 没有终端管理器（宿主没接 `terminalManager`，`terminalOf` 会抛）= 退回原生 bash，
	// 别把一个半死的工具塞给模型；构建失败同样退回（设置开着也不该让 bash 整个消失）。
	return ({ clientId, conversationId, cwd, manager, kills, lang, deliverNote }) => {
		const settings = options.getSettings(clientId);
		if (!settings?.terminalBash) return undefined;
		const terminals = manager as TerminalManager | undefined;
		if (!terminals) return undefined;
		try {
			return makeTerminalBashTool(terminals, {
				cwd,
				defaultPersist: () => false,
				idleMs: () => Math.max(0, Math.floor(options.getSettings(clientId)?.terminalBashIdleMs ?? 0) || 0),
				maxForegroundMs: () =>
					Math.max(0, Math.floor(options.getSettings(clientId)?.terminalBashMaxForegroundMs ?? 0) || 0),
				kills,
				notifyBackgroundDone: (info) => {
					// 命令在终端里自动转后台、后来跑完了：把结束事实送回对话（否则模型永远等不到结果）。
					let tail = "";
					try {
						const end = terminals.endCursor(info.terminalId);
						if (end !== null)
							tail = stripAnsi(terminals.read(info.terminalId, Math.max(0, end - NOTIFY_TAIL_BYTES))?.data ?? "");
					} catch {}
					void deliverNote(conversationId, terminalBashDoneNote(info, tail), {
						customType: "terminal-bash-done",
						details: { terminalId: info.terminalId, command: info.command, exitCode: info.exitCode },
						triggerTurn: true,
					}).catch(() => {});
				},
				lang,
			});
		} catch {
			return undefined;
		}
	};
}
