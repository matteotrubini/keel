/**
 * 路径边界契约版的守卫：判定算法可注入 `realpath`，于是「链接穿透」「`..` 顺序」能直接测。
 *
 * 以前这些只能靠真建 junction / symlink 验证（Windows 上还需要管理员权限）；现在用一个假的 resolver
 * 就能复现两类洞：
 * 1. 工作区里的链接指向区外 → 必须判越界；
 * 2. `link/../x` 的 OS 语义是先跟随 link 再上跳 → 不能当成 `cwd/x`。
 */
import { describe, expect, it } from "vitest";
import {
	absoluteWithoutCollapse,
	assertInsideRoots,
	isInsideRoots,
	isInsideRootsLexical,
	realPathOrNearest,
	type PathBoundaryEnv,
} from "../../server/core/contracts/path-boundary.js";

/** 假文件系统：`link` 指向区外；其余路径就是自身。 */
function envWithLinks(
	cwd: string,
	links: Record<string, string>,
	platform: "win32" | "posix" = "posix",
): PathBoundaryEnv {
	return {
		cwd,
		platform,
		realpath: (path) => links[path] ?? (path.startsWith("/") || /^[A-Za-z]:/.test(path) ? path : null),
	};
}

describe("path boundary contract", () => {
	it("does not collapse `..` before resolving (OS order matters)", () => {
		expect(absoluteWithoutCollapse("link/../x", "/ws", "posix")).toBe("/ws/link/../x");
		expect(absoluteWithoutCollapse("/abs/../x", "/ws", "posix")).toBe("/abs/../x");
		expect(absoluteWithoutCollapse("", "/ws", "posix")).toBe("/ws");
	});

	it("treats a link inside the workspace that points outside as outside", () => {
		// /ws/link → /outside/link：词法上在区内，真实路径在区外。
		const env = envWithLinks("/ws", { "/ws/link": "/outside/link" });
		expect(isInsideRoots("/ws/link/secret.txt", ["/ws"], "/ws", env)).toBe(false);
		expect(isInsideRoots("/ws/ok.txt", ["/ws"], "/ws", env)).toBe(true);
	});

	it("resolves `link/../x` to the link's parent, not to cwd/x", () => {
		const env = envWithLinks("/ws", { "/ws/link": "/outside/deep/link" });
		// 目标不存在：取最近存在祖先（/outside/deep/link）再上跳一层 → /outside/deep/x
		expect(realPathOrNearest("/ws/link/../x", env)).toBe("/outside/deep/x");
		expect(isInsideRoots("/ws/link/../x", ["/ws"], "/ws", env)).toBe(false);
	});

	it("keeps relative targets relative to the given base, and Windows comparisons case-insensitive", () => {
		const envWin = envWithLinks("C:\\ws", { "C:\\ws\\LINK": "D:\\outside\\link" }, "win32");
		expect(isInsideRoots("sub\\file.txt", ["c:\\WS"], "C:\\ws", envWin)).toBe(true);
		expect(isInsideRoots("LINK\\file.txt", ["C:\\ws"], "C:\\ws", envWin)).toBe(false);
	});

	it("throws with a readable label when the target escapes", () => {
		const env = envWithLinks("/ws", {});
		expect(() => assertInsideRoots("/ws/a.txt", ["/ws"], "写入", env)).not.toThrow();
		expect(() => assertInsideRoots("/etc/passwd", ["/ws"], "写入", env)).toThrow(/写入/);
	});

	it("keeps the lexical variant pure POSIX (remote virtual paths, no realpath)", () => {
		expect(isInsideRootsLexical("/ws/a.txt", ["/ws"])).toBe(true);
		expect(isInsideRootsLexical("/ws/../etc/passwd", ["/ws"])).toBe(false);
		// 词法版不跟随链接：这是它被限定「只给远程虚拟路径」的原因。
		expect(isInsideRootsLexical("relative.txt", ["/"], "/")).toBe(true);
	});
});
