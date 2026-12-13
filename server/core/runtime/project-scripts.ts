import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const MAX_PKG_BYTES = 512 * 1024;
const MAX_SCRIPT_COUNT = 60;

export type ProjectPackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface ProjectQuickCommand {
	name: string;
	command: string;
	description?: string;
	source?: string;
}

function readTextSafe(filePath: string): string | undefined {
	try {
		if (!existsSync(filePath) || statSync(filePath).size > MAX_PKG_BYTES) return undefined;
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

function readScripts(pkgPath: string): { scripts?: Record<string, string>; packageManager?: ProjectPackageManager } {
	const text = readTextSafe(pkgPath);
	if (!text) return {};
	try {
		const raw = JSON.parse(text) as unknown as {
			scripts?: unknown;
			packageManager?: unknown;
		};
		if (!raw || typeof raw !== "object") return {};
		let packageManager: ProjectPackageManager | undefined;
		if (typeof raw.packageManager === "string") {
			const pm = raw.packageManager.split("@")[0]?.trim();
			if (pm === "pnpm" || pm === "yarn" || pm === "bun" || pm === "npm") packageManager = pm;
		}
		if (!raw.scripts || typeof raw.scripts !== "object") return { packageManager };
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw.scripts as Record<string, unknown>)) {
			if (typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, 500);
			if (Object.keys(out).length >= MAX_SCRIPT_COUNT) break;
		}
		return {
			...(Object.keys(out).length > 0 ? { scripts: out } : {}),
			...(packageManager ? { packageManager } : {}),
		};
	} catch {
		return {};
	}
}

function detectPackageManager(dir: string, declared?: ProjectPackageManager): ProjectPackageManager {
	if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
	if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
	if (existsSync(join(dir, "yarn.lock"))) return "yarn";
	if (existsSync(join(dir, "package-lock.json"))) return "npm";
	return declared ?? "npm";
}

function parseMakefileTargets(dir: string): ProjectQuickCommand[] {
	const name = existsSync(join(dir, "Makefile"))
		? "Makefile"
		: existsSync(join(dir, "makefile"))
			? "makefile"
			: undefined;
	if (!name) return [];
	const text = readTextSafe(join(dir, name));
	if (!text) return [];
	const seen = new Set<string>();
	const out: ProjectQuickCommand[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?![=:])/.exec(line);
		if (!m) continue;
		const target = m[1];
		if (target.startsWith(".") || /\.[ocah]$/.test(target) || seen.has(target)) continue;
		seen.add(target);
		out.push({ name: target, command: `make ${target}`, description: name, source: "Makefile" });
		if (out.length >= 30) break;
	}
	return out;
}

function parseJustfileRecipes(dir: string): ProjectQuickCommand[] {
	const name = ["justfile", "Justfile", ".justfile"].find((f) => existsSync(join(dir, f)));
	if (!name) return [];
	const text = readTextSafe(join(dir, name));
	if (!text) return [];
	const seen = new Set<string>();
	const out: ProjectQuickCommand[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (/^\s*(?:alias|export|set)\b/.test(line)) continue;
		const m = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s+[^:=]+)?\s*:\s*(?:#.*)?$/.exec(line);
		if (!m) continue;
		const recipe = m[1];
		if (seen.has(recipe)) continue;
		seen.add(recipe);
		out.push({ name: recipe, command: `just ${recipe}`, description: name, source: "justfile" });
		if (out.length >= 30) break;
	}
	return out;
}

function parsePyprojectScripts(dir: string): ProjectQuickCommand[] {
	const text = readTextSafe(join(dir, "pyproject.toml"));
	if (!text) return [];
	const useUv = existsSync(join(dir, "uv.lock"));
	const out: ProjectQuickCommand[] = [];
	const seen = new Set<string>();
	let section = "";
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const sec = /^\[([^\]]+)\]$/.exec(line);
		if (sec) {
			section = sec[1].trim();
			continue;
		}
		const kv = /^"?([A-Za-z0-9_.-]+)"?\s*=\s*(.+)$/.exec(line);
		if (!kv) continue;
		const key = kv[1];
		if (seen.has(key)) continue;
		let command: string | undefined;
		if (section === "project.scripts" || section === "tool.poetry.scripts") {
			command = useUv ? `uv run ${key}` : key;
		} else if (section === "tool.pdm.scripts") {
			command = `pdm run ${key}`;
		} else if (section === "tool.poe.tasks") {
			command = `poe ${key}`;
		} else if (section === "tool.uv.scripts") {
			command = `uv run ${key}`;
		}
		if (!command) continue;
		seen.add(key);
		out.push({ name: key, command, description: section, source: "pyproject.toml" });
		if (out.length >= 30) break;
	}
	if (text.includes("[tool.pytest") || existsSync(join(dir, "tests"))) {
		const pytestCmd = useUv ? "uv run pytest" : "pytest";
		if (!seen.has("pytest")) {
			out.push({ name: "pytest", command: pytestCmd, description: "pytest", source: "pyproject.toml" });
		}
	}
	return out;
}

function parseCargoCommands(dir: string): ProjectQuickCommand[] {
	const text = readTextSafe(join(dir, "Cargo.toml"));
	if (!text) return [];
	const hasBin = text.includes("[[bin]]") || existsSync(join(dir, "src", "main.rs"));
	const cmds: ProjectQuickCommand[] = [
		{ name: "cargo build", command: "cargo build", description: "Cargo.toml", source: "Cargo.toml" },
		{ name: "cargo test", command: "cargo test", description: "Cargo.toml", source: "Cargo.toml" },
		{ name: "cargo check", command: "cargo check", description: "Cargo.toml", source: "Cargo.toml" },
	];
	if (hasBin) {
		cmds.unshift({ name: "cargo run", command: "cargo run", description: "Cargo.toml", source: "Cargo.toml" });
	}
	return cmds;
}

function hasAnyEcosystemFile(dir: string): boolean {
	return (
		existsSync(join(dir, "package.json")) ||
		existsSync(join(dir, "Makefile")) ||
		existsSync(join(dir, "makefile")) ||
		existsSync(join(dir, "justfile")) ||
		existsSync(join(dir, "Justfile")) ||
		existsSync(join(dir, ".justfile")) ||
		existsSync(join(dir, "pyproject.toml")) ||
		existsSync(join(dir, "Cargo.toml"))
	);
}

/** 从 cwd 就近向上找 package.json（含 scripts 的那一层），找不到返回 cwd 本身 + 空表。 */
export function resolveProjectScripts(cwd: string): { cwd: string; scripts: Record<string, string> } {
	const start = resolve(cwd || process.cwd());
	let cur: string | undefined = start;
	while (cur) {
		const { scripts } = readScripts(join(cur, "package.json"));
		if (scripts) return { cwd: cur, scripts };
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return { cwd: start, scripts: {} };
}

/**
 * 构建 `project_scripts` 协议帧：保持 `scripts` 向后兼容，并在检测到非 npm 包管理器或
 * Makefile / justfile / pyproject.toml / Cargo.toml 时附带 `packageManager` 与 `extraCommands`。
 */
export function buildProjectScriptsFrame(cwd: string): {
	type: "project_scripts";
	cwd: string;
	scripts: Record<string, string>;
	packageManager?: ProjectPackageManager;
	extraCommands?: ProjectQuickCommand[];
} {
	const start = resolve(cwd || process.cwd());
	const found = resolveProjectScripts(start);
	let scanDir = found.cwd;
	let declaredPm: ProjectPackageManager | undefined;
	if (Object.keys(found.scripts).length > 0) {
		declaredPm = readScripts(join(found.cwd, "package.json")).packageManager;
	} else {
		let cur: string | undefined = start;
		while (cur) {
			if (hasAnyEcosystemFile(cur)) {
				scanDir = cur;
				break;
			}
			const parent = dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
	}
	const pm = detectPackageManager(scanDir, declaredPm);
	const extraCommands = [
		...parseMakefileTargets(scanDir),
		...parseJustfileRecipes(scanDir),
		...parsePyprojectScripts(scanDir),
		...parseCargoCommands(scanDir),
	].slice(0, MAX_SCRIPT_COUNT);
	return {
		type: "project_scripts",
		cwd: scanDir,
		scripts: found.scripts,
		...(pm !== "npm" ? { packageManager: pm } : {}),
		...(extraCommands.length > 0 ? { extraCommands } : {}),
	};
}
