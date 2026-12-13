/**
 * 提示词上下文：**纯类型 + 纯格式化**（`runtime/` 不碰 IO）。
 *
 * 发现「项目里有哪些 AGENTS.md / 技能」是适配器的事（`sources/context-fs.ts`），
 * 这里只定义形状与渲染：`<project_context>` / `<available_skills>` 两个区块的文本由本文件单源产出。
 *
 * 边界：不做发现、不读盘、不解析渲染后的提示词（槽位语义见 `prompt-composer.ts`）。
 */

export interface SkillSummaryEntry {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
}

export interface ContextFileEntry {
	readonly path: string;
	readonly content: string;
}

export interface DiscoveredPromptContext {
	readonly systemPromptFile?: string;
	readonly appendFiles: readonly string[];
	readonly contextFiles: readonly ContextFileEntry[];
}

/**
 * 上下文来源端口：宿主可以换一个实现（例如从设置页注入、或走远程工作区），
 * 引擎的格式化逻辑不受影响。
 */
export interface PromptContextSource {
	discover(options: { cwd: string; agentDir?: string }): DiscoveredPromptContext;
	skills(options: { cwd: string; agentDir?: string }): readonly SkillSummaryEntry[];
}

export function formatContextFilesSection(files: readonly ContextFileEntry[]): string {
	if (files.length === 0) return "";
	return [
		"<project_context>",
		"",
		"Project-specific instructions and guidelines:",
		"",
		...files.map((f) => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`),
		"",
		"</project_context>",
	].join("\n");
}

export function formatSkillsSection(skills: readonly SkillSummaryEntry[]): string {
	if (skills.length === 0) return "";
	const lines = skills.map((s) => `- ${s.name}: ${s.description || s.filePath} (file: ${s.filePath})`);
	return ["<available_skills>", ...lines, "</available_skills>"].join("\n");
}
