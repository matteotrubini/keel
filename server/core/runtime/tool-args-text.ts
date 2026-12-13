/**
 * 工具入参文本的单源（生产者与消费者共用同一份判定，#1136）。
 *
 * `UiToolCallBlock.argumentsText` 是**可选**字段：没有入参时就不写它，而不是写 `{}` 或 `""`。
 * 理由是 `{}` 与「入参还没送达」（ACP 的 `tool_call` 先到、`rawInput` 由 `tool_call_update`
 * 补发）在界面上完全同形，用户无法区分「这个工具确实没有参数」和「参数丢了」。
 *
 * 于是这条知识只有两处表达：
 * - **生产者**（`serialize.ts`、`universal-session.ts`）用 `formatToolArgumentsText()` 写字段；
 * - **消费者**（工具卡渲染、检索索引）用 `hasToolArgumentsText()` 判断要不要当内容。
 *
 * 两者必须成对使用：只改一边就会重新长出「落盘是 `{}`、渲染又当没参数」的分裂。
 * 本模块不 import 任何东西（纯函数），可以被 server / web / 内核三处同时引用。
 */

/** `{}` / `[]` / `null` / 空串 / 全空白：没有可展示的入参。 */
const EMPTY_ARGS_TEXT = /^(?:\{\s*\}|\[\s*\]|null)$/;

function isEmptyPlainObject(value: unknown): boolean {
	if (Array.isArray(value)) return value.length === 0;
	if (value === null || typeof value !== "object") return false;
	return Object.keys(value as Record<string, unknown>).length === 0;
}

/**
 * 入参**值**是否值得落盘/展示。
 * `undefined`（引擎没给参数）与空对象/空数组/`null`（含序列化后等价于 `{}` 的对象，如 `{ a: undefined }`）一律算没有。
 */
export function hasToolArguments(args: unknown): boolean {
	return formatToolArgumentsText(args, { pretty: false }) !== undefined;
}

/**
 * 入参**值** → `argumentsText`。没有入参时返回 `undefined`（调用方应省略该字段）。
 *
 * `pretty` 默认缩进 2 空格（聊天里直接可读）；pi 侧沿用紧凑格式以免改变既有转录形态。
 */
export function formatToolArgumentsText(args: unknown, opts: { pretty?: boolean } = {}): string | undefined {
	if (args === undefined || args === null || isEmptyPlainObject(args)) return undefined;
	const text = opts.pretty === false ? JSON.stringify(args) : JSON.stringify(args, null, 2);
	// 对 `JSON.stringify` 结果再用同一消费者判定兜底（覆盖 `{ a: undefined }`、自定义 `toJSON()` 等）。
	return hasToolArgumentsText(text) ? text : undefined;
}

/**
 * 入参**文本**是否要当内容渲染（工具卡参数区 / 检索索引）。
 *
 * 空形态一律不渲染，历史会话里已经落盘的 `{}` 也靠这一条兜住（旧数据不回溯）。
 * 流式中的半截 JSON（`{`、`{"path": "a.ts"`）必须继续渲染，否则参数区会在补发时
 * 闪现后消失；所以这里只做字符串判定，不做 `JSON.parse`（也避免每帧解析 200KB 入参）。
 */
export function hasToolArgumentsText(argumentsText?: string): boolean {
	if (typeof argumentsText !== "string") return false;
	const text = argumentsText.trim();
	if (!text) return false;
	return !EMPTY_ARGS_TEXT.test(text);
}
