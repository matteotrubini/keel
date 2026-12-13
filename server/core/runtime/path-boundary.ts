/**
 * 路径边界单源（issue #972 / #973）：「目标是否落在授权根内」这个跨模块不变量只在这里判定。
 *
 * 历史上有 5 份各自为政的实现（`approval-rules.isPathInsideRoot`、`tool-guards.isInsideWorkspaceRoots`、
 * `plugins.isInsideWorkspace` / `assertRealInsideGrant`、`plugin-facilities.assertRealInsideRoot`、
 * `plugin-project.isInsideRoot` / `realPathOfNearest`），全是词法比较（`resolve` + `relative`）。词法比较有两类洞：
 *
 * 1. **链接穿透**：工作区里已存在的 junction / symlink 指向区外时（Windows 上 `node_modules/<pkg>`、
 *    `C:\Users\All Users` 都是链接），词法上仍「在区内」—— 默认 `workspace-write-never` 档会静默放行；
 * 2. **`..` 语义**：先 `resolve` 折叠 `..` 会把 `link/../x`（OS 语义：先跟随 link 到区外，再上跳到区外父级）
 *    算成 `cwd/x`；真实写入落在区外。
 *
 * 因此这里按 OS 解析顺序**逐段跟随链接**，目标不存在时用「最近存在祖先的 realpath + 剩余段」，
 * 任何调用点都不要再自己写 `relative(...).startsWith("..")`。
 */
import { realpathSync } from "node:fs";
import {
	assertInsideRoots as assertInsideRootsWith,
	absoluteWithoutCollapse as absoluteWithoutCollapseWith,
	comparablePath as comparablePathWith,
	isInsideRoots as isInsideRootsWith,
	isInsideRootsLexical,
	realPathOrNearest as realPathOrNearestWith,
	type PathBoundaryEnv,
} from "../../../server/core/contracts/path-boundary.js";

export { isInsideRootsLexical } from "../../../server/core/contracts/path-boundary.js";
export type { PathBoundaryEnv, PathPlatform } from "../../../server/core/contracts/path-boundary.js";

/**
 * 宿主环境：**判定算法在契约包**（`server/core/contracts/path-boundary.ts`），
 * 这里只负责注入 `process` 与 `realpathSync`（算法唯一的 IO 依赖就在这两个替身上）。
 */
function hostEnv(platform: "win32" | "posix" = process.platform === "win32" ? "win32" : "posix"): PathBoundaryEnv {
	return {
		cwd: process.cwd(),
		platform,
		realpath: (p) => {
			try {
				return realpathSync.native(p);
			} catch {
				try {
					return realpathSync(p);
				} catch {
					return null;
				}
			}
		},
	};
}

const ENV = hostEnv();

/** 目标（含不存在路径）的真实路径：逐段按 OS 顺序跟随链接。 */
export function realPathOrNearest(raw: string): string {
	return realPathOrNearestWith(raw, ENV);
}

/** 目标真实路径是否落在任一授权根内（**参数次序：target 在前**）。 */
export function isInsideRoots(target: string, roots: readonly string[], base: string = process.cwd()): boolean {
	return isInsideRootsWith(target, roots, base, ENV);
}

/** 越界即抛错（`label` 用来让失败信息可读：越界的是哪类目标）。 */
export function assertInsideRoots(target: string, roots: readonly string[], label?: string): void {
	assertInsideRootsWith(target, roots, label, ENV);
}

/** 仅供包内/测试使用的路由器：把平台与 cwd 显式传进来（跨平台语义要能直测）。 */
export const __pathBoundaryInternals = {
	absoluteWithoutCollapse: absoluteWithoutCollapseWith,
	comparablePath: comparablePathWith,
	env: ENV,
};
