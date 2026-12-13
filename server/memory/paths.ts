import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { assertInsideRoots } from "../core/runtime/path-boundary.js";
import type { MemoryCaller } from "./types.js";

/**
 * 通用记忆路径与 Scope 安全边界。
 * 所有存储均收口在 `<dataDir>/memory/<scope>/<relPath>.md`。
 */

const SCOPE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_SCOPES = new Set([".index", "node_modules", ".git"]);
/** 需要两段才算一个 scope 的命名空间（`bot/<id>`、`plugin/<id>`、`workspace/<slug>`）。 */
const MULTI_SEGMENT_NAMESPACES = new Set(["bot", "plugin", "workspace"]);
/** 目录深度上限：与 `MemoryService.treeAll` 的遍历深度同一条，深处的东西面板本来也看不到。 */
const MEMORY_MAX_FOLDER_DEPTH = 8;

export function memoryBaseDir(dataDir: string): string {
	return join(resolve(dataDir), "memory");
}

export function memoryIndexDir(dataDir: string): string {
	return join(memoryBaseDir(dataDir), ".index");
}

/**
 * 归一化并校验 scope（允许嵌套相对段，如 `"global"`、`"bot/qq-helper"`、`"plugin/notes"`）。
 * 禁止空串、绝对路径、`..`、隐藏索引目录 `.index` 与非法字符。
 */
export function normalizeMemoryScope(rawScope: string): string {
	const raw = String(rawScope ?? "")
		.trim()
		.replace(/\\/g, "/");
	if (!raw) throw new Error("Memory scope cannot be empty");
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
		throw new Error(`Memory scope must be relative: ${rawScope}`);
	}
	const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
	if (parts.length === 0 || parts.length > 4) {
		throw new Error(`Invalid memory scope depth: ${rawScope}`);
	}
	for (const seg of parts) {
		if (seg === ".." || RESERVED_SCOPES.has(seg) || !SCOPE_SEGMENT_RE.test(seg)) {
			throw new Error(`Invalid memory scope segment "${seg}" in "${rawScope}"`);
		}
	}
	return parts.join("/");
}

/**
 * 归一化 scope 内的相对 Markdown 路径（强制 `.md` 扩展名，禁止越界与隐藏点文件）。
 */
export function normalizeMemoryDocPath(rawPath: string): string {
	let raw = String(rawPath ?? "")
		.trim()
		.replace(/\\/g, "/");
	if (!raw) throw new Error("Memory document path cannot be empty");
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
		throw new Error(`Memory document path must be relative: ${rawPath}`);
	}
	if (!raw.toLowerCase().endsWith(".md")) {
		raw = `${raw}.md`;
	}
	return normalizeMemoryRelSegments(raw, `memory document path "${rawPath}"`);
}

/**
 * 归一化「只有路径、没有文件」的相对路径（空文件夹、显示别名的键）。
 * 段规则与文章路径**完全一致**（`normalizeMemoryRelSegments` 单源），只是不强制 `.md`。
 */
export function normalizeMemoryFolderPath(rawPath: string): string {
	const raw = String(rawPath ?? "")
		.trim()
		.replace(/\\/g, "/");
	if (!raw) throw new Error("Memory folder path cannot be empty");
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
		throw new Error(`Memory folder path must be relative: ${rawPath}`);
	}
	const normalized = normalizeMemoryRelSegments(raw, `memory folder path "${rawPath}"`);
	if (normalized.split("/").length > MEMORY_MAX_FOLDER_DEPTH) {
		throw new Error(`Memory folder path is too deep (max ${MEMORY_MAX_FOLDER_DEPTH}): ${rawPath}`);
	}
	return normalized;
}

/** 目录/文章路径的段规则（单一实现）：禁越界、禁隐藏点文件、禁非法字符。 */
function normalizeMemoryRelSegments(raw: string, label: string): string {
	const normalized = posix.normalize(raw);
	if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
		throw new Error(`Memory path escapes scope: ${label}`);
	}
	for (const seg of normalized.split("/")) {
		if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || /[<>:"|?*\x00-\x1f]/.test(seg)) {
			throw new Error(`Invalid memory path segment "${seg}" in ${label}`);
		}
	}
	return normalized;
}

/**
 * 由 `<dataDir>/memory` 相对路径的段推导 scope（`bot/<id>` 族取两段，其余取一段）。
 * `treeAll`、建/删文件夹、显示别名都从这里取：同一套命名空间规则不该有好几份。
 */
export function scopeOfMemorySegments(parts: readonly string[]): string {
	const clean = parts.filter(Boolean);
	if (clean.length === 0) throw new Error("Memory path cannot be empty");
	return MULTI_SEGMENT_NAMESPACES.has(clean[0]) && clean.length >= 2 ? `${clean[0]}/${clean[1]}` : clean[0];
}

/** `scopeOfMemorySegments` 的字符串入口（路径相对 `<dataDir>/memory`）。 */
export function scopeOfMemoryPath(path: string): string {
	return scopeOfMemorySegments(
		String(path ?? "")
			.trim()
			.replace(/\\/g, "/")
			.split("/")
			.filter(Boolean),
	);
}

/**
 * 解析 scope 根目录并校验其真实路径严格落在 `<dataDir>/memory` 内。
 */
export function resolveScopeRoot(dataDir: string, scope: string, ensure = false): { scope: string; root: string } {
	const cleanScope = normalizeMemoryScope(scope);
	const base = memoryBaseDir(dataDir);
	if (ensure) mkdirSync(base, { recursive: true });
	const root = join(base, ...cleanScope.split("/"));
	assertInsideRoots(root, [base], "memory scope");
	if (ensure) mkdirSync(root, { recursive: true });
	return { scope: cleanScope, root };
}

/**
 * 解析并校验某篇 `.md` 文档的真实路径，确保不通过软链接或 `..` 逃逸出 `<scope>` 根。
 */
export function resolveMemoryDocFullPath(
	dataDir: string,
	scope: string,
	relPath: string,
	ensureScopeDir = false,
): { scope: string; relPath: string; scopeRoot: string; fullPath: string } {
	const { scope: cleanScope, root: scopeRoot } = resolveScopeRoot(dataDir, scope, ensureScopeDir);
	const cleanRel = normalizeMemoryDocPath(relPath);
	const fullPath = join(scopeRoot, ...cleanRel.split("/"));
	assertInsideRoots(fullPath, [scopeRoot], "memory document");
	return { scope: cleanScope, relPath: cleanRel, scopeRoot, fullPath };
}

/**
 * 校验调用方是否有权访问指定 scope。
 */
export function assertCallerScopeAccess(caller: MemoryCaller, scope: string): void {
	const allowed = caller.allowedScopes;
	if (!allowed || allowed.length === 0) return;
	if (allowed.includes("*")) return;
	for (const pattern of allowed) {
		const clean = pattern.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		if (!clean) continue;
		if (clean === scope) return;
		if (clean.endsWith("/*")) {
			const prefix = clean.slice(0, -1); // 保留末尾 "/"
			if (scope.startsWith(prefix) || scope === clean.slice(0, -2)) return;
		}
	}
	throw new Error(`Caller "${caller.kind}:${caller.id}" is not authorized for memory scope "${scope}"`);
}

/**
 * 将工作区绝对路径稳定映射为合法的 `workspace/<slug>-<hash6>` scope。
 * 既保留可读目录名（ASCII 安全段），又通过短哈希避免同名不同路径碰撞。
 */
export function workspaceScopeForCwd(cwd: string): string {
	const resolved = resolve(String(cwd || process.cwd()));
	const base = basename(resolved)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+|[-_.]+$/g, "")
		.slice(0, 40);
	const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 6);
	const segment = base ? `${base}-${hash}` : `ws-${hash}`;
	return `workspace/${segment}`;
}

/** 判断一个 scope 字符串是否属于全局记忆层命名空间（区别于 Bot 传统结构化 scope）。 */
export function isUniversalMemoryScope(scope: string): boolean {
	const s = String(scope ?? "")
		.trim()
		.replace(/\\/g, "/");
	return s === "global" || s.startsWith("workspace/") || s.startsWith("bot/") || s.startsWith("plugin/");
}
