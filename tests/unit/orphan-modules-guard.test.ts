/**
 * 服务端 / 内核孤儿模块棘轮守卫（对应 issue #1052 判据 B3）：
 *
 * 重写或重构时最隐蔽的回归之一是「代码搬进 `server/` 或 `server/core/runtime/` 了，单测也绿着，
 * 但整个生产依赖图里 0 处 import 它」（如 0.123 重写后多块能力曾长期沉睡）。
 *
 * 这里用 ESTree AST 构建生产代码静态/动态 import 图（覆盖 `server/`、`web/src/`、
 * `desktop/`、`bin/`、`scripts/`、`plugins/`、`extensions/`、`browser/`、`shared/`、`mobile/`
 * 以及 `package.json` 中的 `dist/` 入口）：
 *   · 纯 re-export shim / barrel（所有顶层语句都是带 `source` 的 `export ... from`）自动豁免；
 *   · 其余 `server/` 与 `server/core/runtime/` 下的非 `.d.ts` 模块必须至少有一处生产代码 import；
 *   · 存量 0-import 模块收敛在 `KNOWN_ORPHANS` 棘轮表：**只许变短，不许新增**；
 *     一旦被重新接回、改为 shim 或清理删除，反陈旧断言会要求同步移出棘轮表。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parsers } from "prettier/plugins/typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"] as const;

const EXTERNAL_ROOTS = [
	"web/src",
	"keel-engine/src",
	"desktop",
	"bin",
	"scripts",
	"plugins",
	"extensions",
	"browser",
	"shared",
	"mobile",
] as const;

const SKIP_SEGMENTS = [
	"/node_modules/",
	"/dist/",
	"/web/dist/",
	"/.git/",
	"/.safe-exec/",
	"/client/vendor/",
	"/plugins/legado-web/client/",
	"/plugins/vscode-editor/client/",
	"/plugins/db-client/client/",
	"/plugins/run-trace/client/",
	"/plugins/wechat-ilink/client/",
	"/plugins/page-picker/extension/",
];

function toPosix(relPath: string): string {
	return relPath.replace(/\\/g, "/");
}

function relFromRoot(absPath: string): string {
	return toPosix(relative(ROOT, absPath));
}

function walkDir(absDir: string, exts: readonly string[], out: string[] = []): string[] {
	if (!existsSync(absDir)) return out;
	for (const entry of readdirSync(absDir, { withFileTypes: true })) {
		const full = join(absDir, entry.name);
		const norm = `/${relFromRoot(full)}`;
		if (SKIP_SEGMENTS.some((seg) => norm.includes(seg))) continue;
		if (entry.isDirectory()) {
			walkDir(full, exts, out);
		} else if (exts.some((ext) => entry.name.endsWith(ext))) {
			out.push(full);
		}
	}
	return out;
}

/** 顶层全为 `export ... from "..."` 的纯兼容 shim / barrel 文件。 */
function isReexportOnly(ast: any): boolean {
	const body: any[] = Array.isArray(ast?.body) ? ast.body : [];
	if (body.length === 0) return false;
	return body.every(
		(stmt) =>
			stmt.type === "ExportAllDeclaration" ||
			(stmt.type === "ExportNamedDeclaration" && stmt.source != null && stmt.declaration == null),
	);
}

function recordSpecifier(imported: Set<string>, fromRelPosix: string, spec: string): void {
	if (spec.startsWith(".")) {
		const joined = toPosix(normalize(join(dirname(fromRelPosix), spec)));
		const tsCand = joined.replace(/\.(js|mjs|cjs)$/, ".ts");
		const tsxCand = joined.replace(/\.(js|mjs|cjs)$/, ".tsx");
		for (const candidate of [joined, tsCand, tsxCand, `${joined}.ts`, `${joined}.tsx`, `${joined}/index.ts`]) {
			imported.add(candidate);
		}
	}
	const distMatch = spec.match(/(?:^|\/)dist\/(server\/[^"'`\s]+)\.(?:js|mjs)$/);
	if (distMatch?.[1]) {
		imported.add(toPosix(normalize(`${distMatch[1]}.ts`)));
	}
}

function collectImportsFromAst(ast: any, fromRelPosix: string, imported: Set<string>): void {
	const stack: any[] = [ast];
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node || typeof node !== "object") continue;

		if (
			(node.type === "ImportDeclaration" ||
				node.type === "ExportNamedDeclaration" ||
				node.type === "ExportAllDeclaration") &&
			node.source?.type === "Literal" &&
			typeof node.source.value === "string"
		) {
			recordSpecifier(imported, fromRelPosix, node.source.value);
		} else if (
			node.type === "ImportExpression" &&
			node.source?.type === "Literal" &&
			typeof node.source.value === "string"
		) {
			recordSpecifier(imported, fromRelPosix, node.source.value);
		} else if (
			node.type === "CallExpression" &&
			node.callee?.type === "Identifier" &&
			node.callee.name === "require" &&
			node.arguments?.[0]?.type === "Literal" &&
			typeof node.arguments[0].value === "string"
		) {
			recordSpecifier(imported, fromRelPosix, node.arguments[0].value);
		} else if (node.type === "Literal" && typeof node.value === "string" && node.value.includes("dist/")) {
			recordSpecifier(imported, fromRelPosix, node.value);
		}

		for (const [key, value] of Object.entries(node)) {
			if (key === "loc" || key === "range" || key === "comments" || key === "tokens" || key === "parent") continue;
			if (Array.isArray(value)) {
				for (const child of value) stack.push(child);
			} else if (value && typeof value === "object") {
				stack.push(value);
			}
		}
	}
}

function buildImportGraph(): { targets: string[]; imported: Set<string>; reexportOnly: Set<string> } {
	const imported = new Set<string>();
	const reexportOnly = new Set<string>();

	// 1. 扫描目标目录（`server/` 已包含 `server/core/runtime`——再单列一次会重复解析同一文件）。
	const targetAbsFiles = walkDir(join(ROOT, "server"), [".ts"]).filter(
		(f) => !f.endsWith(".d.ts") && !f.split(/[\\/]/).includes("testing"),
	);
	const targets: string[] = [];

	for (const abs of targetAbsFiles) {
		const rel = relFromRoot(abs);
		targets.push(rel);
		const ast = parsers.typescript.parse(readFileSync(abs, "utf8"), { filepath: abs } as any);
		if (isReexportOnly(ast)) reexportOnly.add(rel);
		collectImportsFromAst(ast, rel, imported);
	}

	// 2. 扫描外部生产根（仅当文件源码提到 server/、server/core/runtime 或 dist/ 时才做 AST 解析，保持秒级）。
	const externalHintRe = /server\/|dist\//;
	for (const rootDir of EXTERNAL_ROOTS) {
		for (const abs of walkDir(join(ROOT, rootDir), CODE_EXTS)) {
			const src = readFileSync(abs, "utf8");
			if (!externalHintRe.test(src)) continue;
			const rel = relFromRoot(abs);
			const ast = parsers.typescript.parse(src, { filepath: abs } as any);
			collectImportsFromAst(ast, rel, imported);
		}
	}

	// 3. `package.json` 的入口脚本（如 `dist/server/index.js`、`dist/server/resolve-global-sdk.js`）。
	const pkgJson = readFileSync(join(ROOT, "package.json"), "utf8");
	for (const m of pkgJson.matchAll(/dist\/(server\/[^"'\s]+)\.(?:js|mjs)/g)) {
		if (m[1]) imported.add(toPosix(normalize(`${m[1]}.ts`)));
	}

	return { targets: targets.sort(), imported, reexportOnly };
}

/**
 * 已知 0-import 存量模块（棘轮：只许变短，不许新增）。
 * 新建模块若挂不上生产依赖图，必须真正接线而不是塞进这张表。
 */
const KNOWN_ORPHANS: Record<string, string> = {
	"server/core/contracts/delivery-semantics.ts":
		"跨引擎投递语义的共同词汇：只由 tests/unit/delivery-semantics.test.ts 对齐两个引擎的判据，按设计不进生产调用链",
	"server/context-budget-runner.ts": "0.123 重写后尚未重新接入内核的上下文预算执行器",
	"server/context-usage.ts": "旧版上下文用量统计实现，内核侧改由 adapters/sdk/session-stats 提供",
	"server/core-state-adapter.ts": "迁移期适配层实现，当前仅由单测覆盖",
	"server/edit-tool.ts": "旧版 edit 工具封装，当前改走 SDK 内置 + guarded 包装",
	"server/env-registry.ts": "环境变量事实源清单，当前由文档与单测校验",
	"server/eval-tool.ts": "旧版 eval 工具实现，已由 codemode 扩展替代",
	"server/evidence-tool-hooks.ts": "0.123 重写后尚未重新接入内核的证据外置钩子",
	"server/extension-guards.ts": "0.123 重写后尚未重新接入内核的扩展守卫",
	"server/goal-evidence.ts": "目标证据校验模块，当前仅由单测覆盖",
	"server/load-timing.ts": "历史加载耗时探针，供独立基准脚本使用",
	"server/load-tools-tool.ts": "旧版 load_tools 工厂，内核侧已迁至 server/core/runtime/adapters/tools/load-tools.ts",
	"server/message-deletion.ts": "旧版消息删除实现，内核侧改由 domains/turns/entries 提供",
	"server/message-entry-resolver.ts": "旧版消息条目解析器，重写后未再接入",
	"server/plan-manager.ts": "旧版计划管理器，重写后未再接入",
	"server/plugin-llm.ts": "插件直调 LLM 实现（server/plugins.ts 仅类型引用，运行时 completeForPlugins 待接回）",
	"server/provider-payload-overrides.ts": "采样参数覆盖模块，重写后尚未重新接入",
	"server/request-context.ts": "请求上下文裁剪钩子，重写后尚未重新接入",
	"server/sandbox-runtime-gate.ts": "沙盒运行期门禁模块，当前仅由单测覆盖",
	"server/session-list-index.ts": "旧版会话列表索引缓存，重写后未再接入",
	"server/skill-maintenance.ts": "技能维护辅助模块，当前仅由单测覆盖",
	"server/subagent-budget.ts": "旧版子代理预算模块，当前仅由单测覆盖",
	"server/subagent-task.ts": "旧版子代理任务状态模块，当前仅由单测覆盖",
	"server/workspace-snapshot.ts": "工作区快照模块，当前仅由单测覆盖",
};

const { targets, imported, reexportOnly } = buildImportGraph();

describe("服务端 / 内核孤儿模块棘轮守卫（#1052 B3）", () => {
	it("扫描到的模块与依赖边规模正常（防守卫空转）", () => {
		expect(targets.length).toBeGreaterThanOrEqual(500);
		expect(imported.size).toBeGreaterThanOrEqual(500);
		expect(imported.has("server/index.ts")).toBe(true);
	});

	it("server/ 与 server/core/runtime/ 下不许新增 0-import 孤儿模块", () => {
		const unexpected = targets.filter((rel) => !imported.has(rel) && !reexportOnly.has(rel) && !(rel in KNOWN_ORPHANS));
		expect(
			unexpected,
			`以下生产模块在全仓没有任何 import（= 代码写完/搬完但未接线）：\n${unexpected.join("\n")}\n` +
				`请真正接入生产调用链，或确认无用后删除；不要无故追加到 KNOWN_ORPHANS。`,
		).toEqual([]);
	});

	it("KNOWN_ORPHANS 棘轮表没有陈旧条目（接回、删掉或改成 shim 后必须同步移除）", () => {
		const targetSet = new Set(targets);
		const stale = Object.keys(KNOWN_ORPHANS).filter(
			(rel) => !targetSet.has(rel) || imported.has(rel) || reexportOnly.has(rel),
		);
		expect(stale, `以下条目已不再是孤儿模块，请从 KNOWN_ORPHANS 删除：${stale.join(", ")}`).toEqual([]);
	});
});
