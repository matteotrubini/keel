import type { ServerMessage } from "../protocol.js";

/**
 * 页内操作（浏览器工具与宿主之间唯一的回调面）。
 *
 * 类型单源在这里，而不是在 `browser-page-tool.ts`：内核只认这一层结构，工具定义归谁
 * （内核的 `browser_page`、宿主的 `browser_script` / `browser_design`）都不影响它。
 */
export type PageCallRequest = Omit<Extract<ServerMessage, { type: "page_request" }>, "id" | "type">;

export type PageCallResult = { ok: true; result?: unknown } | { ok: false; error: string };

export type PageCallFn = (req: PageCallRequest, signal: { aborted?: boolean }) => Promise<PageCallResult>;
