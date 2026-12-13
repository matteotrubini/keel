/**
 * 项目上下文 / 技能发现（`PromptContextSource` 的 fs 实现，端口实现层）。
 *
 * 为什么放在 `sources/` 而不是 `runtime/`：不变量 1 要求 `runtime/` 与 `kernel/` 不碰
 * `node:fs` / `node:child_process`——IO 只能住在**端口实现**里。发现逻辑本质是「在磁盘上找文件」，
 * 所以它是适配器；`runtime/context-files.ts` 只留下纯类型与格式化（守卫：`keel-engine-kernel.test.ts`）。
 *
 * 边界：只读、有字节上限、坏文件一律当不存在（不抛）；不做缓存（每次组装提示词时调用，成本可接受）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
	ContextFileEntry,
	DiscoveredPromptContext,
	PromptContextSource,
	SkillSummaryEntry,
} from "../runtime/context-files.js";

const CONTEXT_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
/** 与旧 pi 引擎 `server/global-prompt-files.ts` 对齐：单文件上限 512KB。 */
const MAX_CONTEXT_FILE_BYTES = 512 * 1024;

function readTextFileSafe(filePath: string): string | null {
	try {
		if (!existsSync(filePath)) return null;
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0 || st.size > MAX_CONTEXT_FILE_BYTES) return null;
		const text = readFileSync(filePath, "utf8");
		if (text.includes("\0")) return null;
		const trimmed = text.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}

/**
 * 发现全局与项目级提示词上下文文件（零依赖旧 pi 引擎）：
 * - 全局（`agentDir`）：`SYSTEM.md`、`APPEND_SYSTEM.md`、全局 `AGENTS.md` / `CLAUDE.md`；
 * - 项目（从 `cwd` 向上遍历至目录根或 git 根，外层优先）：各层 `AGENTS.md` / `CLAUDE.md` 及 `.pi/SYSTEM.md` / `.pi/APPEND_SYSTEM.md`。
 */
export function discoverPromptContextFiles(options: { cwd: string; agentDir?: string }): DiscoveredPromptContext {
	const seenPaths = new Set<string>();
	const contextFiles: ContextFileEntry[] = [];
	const appendFiles: string[] = [];
	let systemPromptFile: string | undefined;

	const addContextFile = (filePath: string) => {
		const abs = resolve(filePath);
		if (seenPaths.has(abs)) return;
		const content = readTextFileSafe(abs);
		if (!content) return;
		seenPaths.add(abs);
		contextFiles.push({ path: abs.replace(/\\/g, "/"), content });
	};

	const addAppendFile = (filePath: string) => {
		const abs = resolve(filePath);
		if (seenPaths.has(abs)) return;
		const content = readTextFileSafe(abs);
		if (!content) return;
		seenPaths.add(abs);
		appendFiles.push(content);
	};

	// 1. 全局目录（agentDir，如 ~/.pi/agent）
	if (options.agentDir) {
		const globalDir = resolve(options.agentDir);
		const globalSystem = readTextFileSafe(join(globalDir, "SYSTEM.md"));
		if (globalSystem) systemPromptFile = globalSystem;
		addAppendFile(join(globalDir, "APPEND_SYSTEM.md"));
		for (const name of CONTEXT_FILENAMES) {
			addContextFile(join(globalDir, name));
		}
	}

	// 2. 项目层级（从 cwd 向上收集到 git 根或文件系统根，按外层 → 内层排序）
	const ancestors: string[] = [];
	let cursor = resolve(options.cwd);
	while (true) {
		ancestors.push(cursor);
		if (existsSync(join(cursor, ".git"))) break;
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	ancestors.reverse();

	for (const dir of ancestors) {
		for (const name of CONTEXT_FILENAMES) {
			addContextFile(join(dir, name));
		}
	}

	// 3. 项目级 .pi/SYSTEM.md 与 .pi/APPEND_SYSTEM.md（覆盖/追加在最内层 cwd）
	const projectPiDir = join(resolve(options.cwd), ".pi");
	const projectSystem = readTextFileSafe(join(projectPiDir, "SYSTEM.md"));
	if (projectSystem) systemPromptFile = projectSystem;
	addAppendFile(join(projectPiDir, "APPEND_SYSTEM.md"));

	return {
		...(systemPromptFile ? { systemPromptFile } : {}),
		appendFiles,
		contextFiles,
	};
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	let name = fallbackName;
	let description = "";
	if (match?.[1]) {
		for (const line of match[1].split(/\r?\n/)) {
			const m = line.match(/^\s*(name|description)\s*:\s*(.+?)\s*$/);
			if (!m) continue;
			const val = m[2]!.replace(/^["']|["']$/g, "").trim();
			if (m[1] === "name" && val) name = val;
			else if (m[1] === "description" && val) description = val;
		}
	}
	if (!description) {
		const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
		description =
			body
				.split(/\r?\n/)
				.find((l) => l.trim() && !l.startsWith("#"))
				?.trim()
				.slice(0, 200) ?? "";
	}
	return { name, description };
}

/**
 * 发现全局（`<agentDir>/skills`）与项目级（`<cwd>/.pi/skills`、`<cwd>/.agents/skills`）技能摘要。
 */
export function discoverSkillSummaries(options: { cwd: string; agentDir?: string }): SkillSummaryEntry[] {
	const roots: string[] = [];
	if (options.agentDir) roots.push(join(resolve(options.agentDir), "skills"));
	roots.push(join(resolve(options.cwd), ".pi", "skills"));
	roots.push(join(resolve(options.cwd), ".agents", "skills"));

	const byName = new Map<string, SkillSummaryEntry>();
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let entries;
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			const skillFile = join(root, entry.name, "SKILL.md");
			const raw = readTextFileSafe(skillFile);
			if (!raw) continue;
			const { name, description } = parseSkillFrontmatter(raw, entry.name);
			byName.set(name, { name, description, filePath: skillFile.replace(/\\/g, "/") });
		}
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 端口默认实现（本地磁盘）：宿主不注入 `PromptContextSource` 时用它。 */
export const fsPromptContextSource: PromptContextSource = {
	discover: discoverPromptContextFiles,
	skills: discoverSkillSummaries,
};
