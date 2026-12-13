/**
 * 责任：钉住对话内核（`server/core/conversation`）的解耦边界（I8）——零宿主依赖、零第三方依赖，
 * 任意相对 import 都不得逃出内核目录。
 *
 * 边界：只看 import 说明符与解析后的落点，不判断运行时行为。内核搬迁前用「路径里含 `server/`」
 * 判越界；搬进 `server/core/conversation` 后该子串判据失效（相对说明符本就不带树名），
 * 改为按落点判定——严格强于原来那条。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const kernelRoot = join(here, "..", "..", "server", "core", "conversation");

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

const IMPORT = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;

function importsOf(file: string): string[] {
	const source = readFileSync(file, "utf8");
	return [...source.matchAll(IMPORT)].map((match) => match[1]);
}

function isInside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

describe("对话内核的解耦边界（I8）", () => {
	it("组件内只允许 node 内建与包内相对引用", () => {
		const offenders: string[] = [];
		const files = walk(kernelRoot);
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			for (const specifier of importsOf(file)) {
				if (specifier.startsWith("node:") || specifier.startsWith("./") || specifier.startsWith("../")) continue;
				offenders.push(`${relative(kernelRoot, file)} → ${specifier}`);
			}
		}
		expect(offenders, `组件不许依赖宿主或第三方：\n${offenders.join("\n")}`).toEqual([]);
	});

	it("相对引用不许逃出内核目录（含 `../../..` 这类越界写法）", () => {
		const offenders: string[] = [];
		for (const file of walk(kernelRoot)) {
			for (const specifier of importsOf(file)) {
				if (!specifier.startsWith(".")) continue;
				const target = resolve(dirname(file), specifier);
				if (!isInside(kernelRoot, target)) offenders.push(`${relative(kernelRoot, file)} → ${specifier}`);
			}
		}
		expect(offenders, `内核不得回指宿主：\n${offenders.join("\n")}`).toEqual([]);
	});

	it("组件内不出现宿主目录、SDK 与宿主框架的名字", () => {
		const banned = [
			"web/src",
			"desktop/",
			"mobile/",
			"keel-engine/",
			"@earendil-works/",
			"@cindy/",
			"express",
			"electron",
		];
		const offenders: string[] = [];
		for (const file of walk(kernelRoot)) {
			for (const specifier of importsOf(file)) {
				for (const needle of banned) {
					if (specifier.includes(needle)) offenders.push(`${relative(kernelRoot, file)} → ${specifier}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});
});
