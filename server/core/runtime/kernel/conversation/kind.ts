import type { ConversationKind } from "./types.js";

/**
 * 对话种类的分类单源。
 *
 * 三种「像子代理」的东西必须分开说，别再让一处判定兼职：
 * - `subagent` —— 由对话派发的**一次性运行**：不落盘、只活在运行列表与账本里；
 * - `child`    —— 由对话派生的**普通对话**：落项目会话目录、进历史、可续聊（`persist: true`）；
 * - `user`     —— 用户自己开的对话。
 *
 * 判据按用途分两个（都只在这里定义，别在调用点另写 `kind === "subagent"` 的组合）：
 * - `isRunKind`：**派发出来的**东西（`subagent | child`）——家谱/账本/并发/连带关/派发面只认它；
 * - 其它地方直接比 `"subagent"` —— 只对「一次性运行」成立的行为（钉住、`dismiss`、行归属、连带清理）。
 *
 * `kind` 是存储与身份的唯一字段：不再有「kind 说子代理、ephemeral 说不是」这种两处并存。
 */
export function isRunKind(kind: ConversationKind): boolean {
	return kind === "subagent" || kind === "child";
}

/**
 * `conversation(action="spawn")` 的两态映射（**唯一一处**）。
 *
 * `persist` 缺省 = 一次性运行（内存转录，随父结束、不进历史）；
 * `persist: true` = 由对话派生的普通对话（落项目目录、进历史、可续聊）。
 *
 * `kind` 与 `ephemeral` 由这里一起产出：两者不可能再各说一套（本 issue 的根因就是它们各说一套）。
 */
export function dispatchedConversationOf(persist: boolean | undefined): {
	kind: ConversationKind;
	ephemeral: boolean;
} {
	return persist === true ? { kind: "child", ephemeral: false } : { kind: "subagent", ephemeral: true };
}

/**
 * 用户可见的「临时对话」（左栏临时徽标 + 画顶「不会保存」横幅）：只对**用户自己开的草稿**成立。
 * 派发出去的运行即使也不落盘，也不是草稿——把存储事实直接投影成 UI 概念就是本 issue 的另一半。
 */
export function isDraftEphemeral(kind: ConversationKind, ephemeral: boolean): boolean {
	return ephemeral && !isRunKind(kind);
}
