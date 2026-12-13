/**
 * 路径边界单源（契约版）：**判定算法**在这里，`realpath` 由调用方注入。
 *
 * 为什么蒸发出 IO：链接穿透与 `..` 语义的判定必须按 OS 解析顺序逐段跟随链接（见原实现注释），
 * 而"怎么 realpath"是宿主的事（本地 fs / 远程虚拟路径 / 测试替身）。算法 + 注入的 resolver =
 * 同一份判定、可直测、零 IO。
 *
 * 依赖：只用 `node:path`（纯字符串逻辑；`win32` / `posix` 两套实现都在里面）。
 * 宿主版本（`server/core/runtime/path-boundary.ts`）负责注入 `process` 与 `realpathSync`。
 */
import { posix, win32 } from "node:path";

export type PathPlatform = "win32" | "posix";

export interface PathBoundaryEnv {
	/** 相对路径的基准（通常是 `process.cwd()`）。 */
	readonly cwd: string;
	readonly platform: PathPlatform;
	/** 逐段解析：返回真实路径，或 `null`（该段不存在 / 不可解析）。 */
	readonly realpath: (path: string) => string | null;
}

interface PathImpl {
	readonly sep: string;
	readonly isAbsolute: (p: string) => boolean;
	readonly parse: typeof posix.parse;
	readonly dirname: (p: string) => string;
}

const implOf = (platform: PathPlatform): PathImpl =>
	platform === "win32"
		? { sep: "\\", isAbsolute: win32.isAbsolute, parse: win32.parse, dirname: win32.dirname }
		: { sep: "/", isAbsolute: posix.isAbsolute, parse: posix.parse, dirname: posix.dirname };

/**
 * 把（可能相对的）raw 拼成绝对路径，但**不**折叠 `..`：折叠会改变 OS 解析顺序
 * （`link/../x` 的 OS 语义是先跟随 link 再上跳）。空串按 `base` 处理。
 */
export function absoluteWithoutCollapse(raw: string, base: string, platform: PathPlatform = "posix"): string {
	const impl = implOf(platform);
	const value = toPlatformSeparators(String(raw ?? ""), platform);
	const baseValue = toPlatformSeparators(base, platform);
	if (value === "") return baseValue;
	if (impl.isAbsolute(value)) return value;
	const trimmedBase = baseValue.length > 1 && baseValue.endsWith(impl.sep) ? baseValue.slice(0, -1) : baseValue;
	return trimmedBase.endsWith(impl.sep) ? `${trimmedBase}${value}` : `${trimmedBase}${impl.sep}${value}`;
}

/** Windows 上 `/` 与 `\` 等价：逐段 `dirname` 要求统一成平台分隔符，否则 `..` 退不上去。 */
export function toPlatformSeparators(p: string, platform: PathPlatform): string {
	return platform === "win32" ? p.replace(/\//g, "\\") : p;
}

function joinChild(parent: string, name: string, platform: PathPlatform): string {
	const sep = implOf(platform).sep;
	return new RegExp(`[\\\\/]$`).test(parent) ? `${parent}${name}` : `${parent}${sep}${name}`;
}

/**
 * 目标（含不存在路径）的真实路径：逐段按 OS 顺序解析，每段尽量换成 realpath；
 * 某段起不存在时，其后各段按字面拼在「最近存在祖先的 realpath」后面。
 */
export function realPathOrNearest(raw: string, env: PathBoundaryEnv): string {
	const impl = implOf(env.platform);
	const abs = absoluteWithoutCollapse(String(raw ?? ""), env.cwd, env.platform);
	const parsed = impl.parse(abs);
	const root = parsed.root || `${impl.parse(env.cwd).root}`;
	// 认不出根（盘符相对路径等畸形输入）就原样返回：调用方按「不在任何根内」处理，不猜。
	if (!abs.startsWith(root)) return abs;
	let current = root;
	let resolvable = true;
	for (const segment of abs.slice(root.length).split(/[\\/]+/)) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			current = impl.dirname(current);
			continue;
		}
		const next = joinChild(current, segment, env.platform);
		if (resolvable) {
			const real = env.realpath(next);
			if (real !== null) {
				current = real;
				continue;
			}
			resolvable = false;
		}
		current = next;
	}
	return current;
}

/** 比较键：分隔符归一 + 去尾斜杠 + Windows 大小写折叠（Windows 路径不分大小写）。 */
export function comparablePath(p: string, platform: PathPlatform): string {
	const slashed = p.replace(/[\\/]+/g, "/");
	const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
	return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** 目标真实路径是否落在任一授权根内（**参数次序：target 在前**）。 */
export function isInsideRoots(target: string, roots: readonly string[], base: string, env: PathBoundaryEnv): boolean {
	const targetKey = comparablePath(
		realPathOrNearest(absoluteWithoutCollapse(String(target ?? ""), base, env.platform), env),
		env.platform,
	);
	for (const root of roots) {
		if (typeof root !== "string" || root.trim() === "") continue;
		const rootKey = comparablePath(
			realPathOrNearest(absoluteWithoutCollapse(root, base, env.platform), env),
			env.platform,
		);
		if (rootKey === "") continue;
		if (targetKey === rootKey) return true;
		if (targetKey.startsWith(rootKey.endsWith("/") ? rootKey : `${rootKey}/`)) return true;
	}
	return false;
}

/** 越界即抛错（`label` 用来让失败信息可读：越界的是哪类目标）。 */
export function assertInsideRoots(
	target: string,
	roots: readonly string[],
	label: string | undefined,
	env: PathBoundaryEnv,
): void {
	if (isInsideRoots(target, roots, env.cwd, env)) return;
	throw new Error(`路径越界（真实路径不在授权根内${label ? `：${label}` : ""}）：${target}`);
}

/**
 * 词法比较版：**只给远程虚拟路径用**（本地没有文件系统可 realpath）。本地路径禁用。
 * 纯 POSIX 字符串逻辑，与平台无关。
 */
export function isInsideRootsLexical(target: string, roots: readonly string[], base = "/"): boolean {
	const normalize = (raw: string): string => {
		const cleaned = String(raw ?? "")
			.replace(/\\/g, "/")
			.trim();
		const rootBase = posix.normalize(String(base ?? "/").replace(/\\/g, "/") || "/").replace(/\/+$/, "") || "/";
		const abs =
			cleaned === "" || cleaned === "."
				? rootBase
				: cleaned.startsWith("/")
					? posix.normalize(cleaned)
					: posix.resolve(rootBase, cleaned);
		return abs.length > 1 ? abs.replace(/\/+$/, "") : abs;
	};
	const targetKey = normalize(target);
	for (const root of roots) {
		if (typeof root !== "string" || root.trim() === "") continue;
		const rootKey = normalize(root);
		if (targetKey === rootKey) return true;
		if (targetKey.startsWith(rootKey.endsWith("/") ? rootKey : `${rootKey}/`)) return true;
	}
	return false;
}
