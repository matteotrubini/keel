/**
 * 内置工具的**描述文案**（唯一一份）。
 *
 * 为什么在契约包：描述会同时进提示词快照与引擎注册面。以前 `keel-driver.ts` 另抄了一张 11 条的小表
 * 当"宿主未起时的 fallback"，两张表已经漂移——`tool_search` / `spawn_subagent` / `codemode` /
 * `ask_user_question` 的兜底文案比真实注册面短，导致同一工具在首轮前后描述不一致。
 * 现在引擎插件与宿主兜底读同一份。
 *
 * 边界：纯字符串，不含 schema / 开关 / 分组（那些在 `tool-catalog.ts`）；也不含插件与 MCP 工具。
 */

export const BUILTIN_TOOL_DESCRIPTIONS = {
	read: "Read UTF-8 text content of a file.",
	write: "Create or overwrite a UTF-8 file.",
	edit: "Replace an exact substring in a file.",
	ls: "List directory entries.",
	grep: "Search file contents by regex or substring.",
	find: "Find files by glob pattern or substring.",
	bash: "Execute a shell command in the workspace.",
	tool_search: "Search deferred tools by keyword and activate matching tools for subsequent turns.",
	codemode:
		"Execute an async JavaScript script in a QuickJS WASM sandbox with access to `tools.<name>(args)` for batching and filtering tool calls.",
	spawn_subagent:
		"Delegate a focused subtask to an isolated subagent. Returns its final summary; with background:true it returns the subagent id immediately and reports completion through the host.",
	cancel_subagent: "Cancel a running subagent by its session id (from spawn_subagent).",
	ask_user_question: "Ask the user one or more structured questions and wait for their answers.",
} as const;

export type BuiltinToolName = keyof typeof BUILTIN_TOOL_DESCRIPTIONS;

/** 提示词快照的形状（`{ name, description }`）：注册面尚未就绪时宿主的兜底清单。 */
export const BUILTIN_TOOL_SUMMARY: readonly { readonly name: BuiltinToolName; readonly description: string }[] = (
	Object.keys(BUILTIN_TOOL_DESCRIPTIONS) as BuiltinToolName[]
).map((name) => ({ name, description: BUILTIN_TOOL_DESCRIPTIONS[name] }));
