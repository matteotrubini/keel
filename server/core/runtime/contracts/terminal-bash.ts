/**
 * 「终端接管 bash」的宿主面：设置 `terminalBash` 开着时，bash 工具换成宿主那支
 * 可见终端实现（`server/terminals.ts` 的 `makeTerminalBashTool`）。
 *
 * 为什么是宿主工厂、而不是内核直接建：终端管理器（PTY / node-pty / 帧格式 / 输出清洗）全在宿主叶子里。
 * 这段分流原本写在宿主 `agent-service`，随该文件删除而丢失 —— 结果是设置还在、UI 还在、
 * **实现却没人调用**（`persist` 因此也变成一句空话）。
 *
 * 契约只有一件事：拿到足够上下文，返回一个能替代 bash 的工具；设置关着就返回 `undefined`（退回 SDK 原生）。
 * 内核不认 PTY、不读设置、不拼文案：设置判定与通知措辞都归宿主。
 */
import type { ServerLang } from "../i18n.js";
import type { NoteStructured } from "./session.js";

export interface TerminalBashRequest {
	clientId: string;
	conversationId: string;
	/** 对话工作目录（与内置 bash 的 cwd 同一份解析结果）。 */
	cwd: string;
	/** 该对话的终端管理器（宿主自己收窄成 `TerminalManager`）。 */
	manager: unknown;
	/** 中止句柄表（每个对话一份，宿主实现与 `abortBash` 共用）。 */
	kills: Set<AbortController>;
	lang: () => ServerLang;
	/**
	 * 把一条系统消息投进对话（**唯一喂轮出口**，内核提供）。
	 * 宿主用它推「终端里后台运行的命令已结束」，措辞与载荷由宿主决定。
	 */
	deliverNote(conversationId: string, text: string, structured?: NoteStructured): Promise<void>;
}

/**
 * 能替代内置 bash 的工具定义。
 *
 * 这里**不 import SDK 的类型**：`contracts/` 层不许直接依赖编码智能体 SDK 的包
 * （守卫：`tests/unit/core-boundaries.test.ts`）。形状由 SDK 决定，转型在适配器边界
 * （`adapters/tools/guarded.ts`）做一次。
 */
export interface TerminalBashTool {
	name: string;
	label?: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: readonly string[];
	parameters?: unknown;
	execute: (...args: never[]) => unknown;
}

/** 返回 `undefined` = 该客户端设置没开 / 拿不到终端管理器（退回 SDK 内置 bash）。 */
export type TerminalBashFactory = (request: TerminalBashRequest) => TerminalBashTool | undefined;
