/**
 * 责任：钉住产品运行时树（`server/core/runtime`）的两条硬边界——不绑宿主、依赖都声明过，
 * 以及「搬家不留双份实现」。原 `keel-package.test.ts` 断言的包骨架（包名/exports/发布用
 * package.json）随 `packages/` 退役一并作废，这里只保留仍然成立且还值钱的部分。
 *
 * 边界：不判断运行时行为，只看 import 图与文件落位。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isShim, walkTypeScript } from "../helpers/guard-roots.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runtimeDir = join(root, "server", "core", "runtime");
const serverDir = join(root, "server");
const runtimeFiles = walkTypeScript(runtimeDir);

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const declared = new Set([
	...Object.keys((rootPkg.dependencies ?? {}) as Record<string, string>),
	...Object.keys((rootPkg.devDependencies ?? {}) as Record<string, string>),
]);
/** 由引擎 SDK 自带、宿主不直接声明的包——`typebox` 是 SDK 的 schema 依赖。 */
const VIA_SDK = new Set(["@earendil-works/pi-coding-agent", "typebox"]);

const IMPORT = /(?:from\s*|import\s*\(\s*)"(\.[^"]+)"/g;
const BARE = /(?:from\s*|import\s*\(\s*)"([^."'\s][^"]*)"/g;

const relOf = (file: string, spec: string) =>
	relative(root, resolve(dirname(file), spec))
		.split(sep)
		.join("/");

describe("运行时树 · 边界", () => {
	it("树在 server/core/runtime，且是真身不是壳", () => {
		expect(runtimeFiles.length).toBeGreaterThan(50);
	});

	it("相对引用不出 server/core —— 运行时不再绑回宿主模块", () => {
		const offenders: string[] = [];
		for (const file of runtimeFiles) {
			for (const m of readFileSync(file, "utf8").matchAll(IMPORT)) {
				const target = relOf(file, m[1]);
				if (target.startsWith("server/") && !target.startsWith("server/core/")) {
					offenders.push(`${relative(root, file).split(sep).join("/")} → ${m[1]}`);
				}
			}
		}
		expect(offenders, `运行时回指宿主：\n${offenders.join("\n")}`).toEqual([]);
	});

	it("裸包依赖都在根 package.json 里声明过（SDK 自带的除外）", () => {
		const used = new Set<string>();
		for (const file of runtimeFiles) {
			for (const m of readFileSync(file, "utf8").matchAll(BARE)) {
				const spec = m[1];
				if (spec.startsWith("node:")) continue;
				used.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
			}
		}
		const missing = [...used].filter((name) => !VIA_SDK.has(name) && !declared.has(name));
		expect(missing, `根 package.json 缺 dependencies：${missing.join(", ")}`).toEqual([]);
	});
});

describe("运行时树 · 搬家完成度", () => {
	it("老位置（server/<rel>）若还有同名模块，只能是 re-export shim", () => {
		const offenders: string[] = [];
		for (const file of runtimeFiles) {
			const rel = relative(runtimeDir, file);
			if (rel === "index.ts") continue;
			const legacy = join(serverDir, rel);
			if (!existsSync(legacy)) continue;
			if (!isShim(readFileSync(legacy, "utf8"))) offenders.push(`server/${rel.split(sep).join("/")}`);
		}
		expect(offenders, `这些模块在新旧两处各有一份实现：\n${offenders.join("\n")}`).toEqual([]);
	});
});
