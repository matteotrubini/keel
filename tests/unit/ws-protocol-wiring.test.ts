/**
 * 双向 WS 协议帧接线守卫（对应 issue #1052 判据 B5）：
 *
 * `server/core/runtime/protocol.ts` 是前后端 WebSocket 协议的唯一事实源，但单靠类型定义拦不住
 * 「重写后后端不再发某帧、前端 handler 永远空等」（#1049 `prompt_queued` / `global_interactions`）
 * 或「后端发了新帧前端忘接 / 协议挂了僵尸命令」这类未接线回归。
 *
 * 这里用 TypeScript ESTree AST 扫描非类型运行时代码（免疫注释、字符串内 `/*`、引号样式与 `as const`）：
 *   1. 每个 `ServerMessage.type`：后端（`ws-refusal.ts` 之外）必须真正在运行时构造 `{ type: "<name>" }`，
 *      且前端（`web/src/`）必须存在对应的消费分支（`case` / `===` / 派发表键）；
 *   2. 每个 `ClientMessage.type`：后端必须存在对应的派发分支，且前端必须存在发送构造。
 *
 * 存量历史遗留项收敛在下方棘轮表里：**只许变短，不许新增**；补接上或从协议移除后，反陈旧断言会要求立即删除条目。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsers } from "prettier/plugins/typescript";
import { describe, expect, it } from "vitest";
import { sourceOf } from "../helpers/guard-roots.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function walkFiles(dir: string, exts: readonly string[], out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			walkFiles(full, exts, out);
		} else if (exts.some((ext) => entry.name.endsWith(ext))) {
			out.push(full);
		}
	}
	return out;
}

function walkAst(node: any, visit: (node: any) => boolean | void): void {
	if (!node || typeof node !== "object") return;
	if (typeof node.type === "string" && visit(node) === false) return;
	for (const [key, value] of Object.entries(node)) {
		if (key === "loc" || key === "range" || key === "comments" || key === "tokens" || key === "parent") continue;
		if (Array.isArray(value)) {
			for (const child of value) walkAst(child, visit);
		} else if (value && typeof value === "object") {
			walkAst(value, visit);
		}
	}
}

/** 剥掉 `as const` / `satisfies ...` / 括号外衣，提取静态字符串字面量。 */
function staticString(node: any): string | null {
	let cur = node;
	while (
		cur &&
		(cur.type === "TSAsExpression" ||
			cur.type === "TSSatisfiesExpression" ||
			cur.type === "TSTypeAssertion" ||
			cur.type === "ParenthesizedExpression")
	) {
		cur = cur.expression;
	}
	if (!cur) return null;
	if (cur.type === "Literal" && typeof cur.value === "string") return cur.value;
	if (cur.type === "TemplateLiteral" && cur.expressions.length === 0 && cur.quasis.length === 1) {
		return cur.quasis[0].value.cooked ?? cur.quasis[0].value.raw ?? null;
	}
	return null;
}

function propertyKey(node: any, computed: boolean): string | null {
	if (!node) return null;
	if (!computed && node.type === "Identifier") return node.name;
	return staticString(node);
}

/** 从 `protocol.ts` 的 `ServerMessage` / `ClientMessage` 联合类型精确抽取全部 `type` 字面量。 */
function extractProtocolTypes(aliasName: "ServerMessage" | "ClientMessage"): string[] {
	const ast = parsers.typescript.parse(readFileSync(sourceOf("protocol"), "utf8"), {} as any);
	const out = new Set<string>();
	for (const stmt of ast.body) {
		const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
		if (decl?.type !== "TSTypeAliasDeclaration" || decl.id?.name !== aliasName) continue;
		walkAst(decl.typeAnnotation, (node) => {
			if (node.type !== "TSPropertySignature") return;
			const key = node.key?.type === "Identifier" ? node.key.name : staticString(node.key);
			if (key !== "type") return;
			walkAst(node.typeAnnotation, (inner) => {
				if (inner.type === "Literal" && typeof inner.value === "string") out.add(inner.value);
			});
		});
	}
	return [...out].sort();
}

interface WireUsage {
	/** 运行时对象字面量构造：`{ type: "x" }`（含条件表达式两分支与 `as const`）。 */
	constructed: Set<string>;
	/** 运行时派发/消费：`case "x":`、`=== "x"` / `!== "x"`、对象派发表键 `x:` / `"x":`。 */
	handled: Set<string>;
}

function collectWireUsage(files: readonly string[]): WireUsage {
	const constructed = new Set<string>();
	const handled = new Set<string>();

	const recordConstructed = (expr: any): void => {
		const direct = staticString(expr);
		if (direct !== null) {
			constructed.add(direct);
			return;
		}
		if (expr?.type === "ConditionalExpression") {
			recordConstructed(expr.consequent);
			recordConstructed(expr.alternate);
		}
	};

	for (const file of files) {
		const ast = parsers.typescript.parse(readFileSync(file, "utf8"), { filepath: file } as any);
		walkAst(ast, (node) => {
			// 跳过纯类型声明与 import/type-export，避免类型定义冒充运行时收发。
			if (
				node.type === "TSTypeAliasDeclaration" ||
				node.type === "TSInterfaceDeclaration" ||
				node.type === "TSTypeAnnotation" ||
				node.type === "TSTypeParameterInstantiation" ||
				node.type === "ImportDeclaration" ||
				node.type === "ExportAllDeclaration" ||
				(node.type === "ExportNamedDeclaration" && node.exportKind === "type")
			) {
				return false;
			}

			if (node.type === "Property") {
				const key = propertyKey(node.key, Boolean(node.computed));
				if (key === "type") recordConstructed(node.value);
				if (key) handled.add(key);
			} else if (node.type === "SwitchCase" && node.test) {
				const val = staticString(node.test);
				if (val !== null) handled.add(val);
			} else if (
				node.type === "BinaryExpression" &&
				(node.operator === "===" || node.operator === "!==" || node.operator === "==" || node.operator === "!=")
			) {
				const left = staticString(node.left);
				const right = staticString(node.right);
				if (left !== null) handled.add(left);
				if (right !== null) handled.add(right);
			}
		});
	}

	return { constructed, handled };
}

const SERVER_TYPES = extractProtocolTypes("ServerMessage");
const CLIENT_TYPES = extractProtocolTypes("ClientMessage");

const BACKEND_FILES = [
	...walkFiles(join(ROOT, "server"), [".ts"]),
	...walkFiles(join(ROOT, "server", "core", "runtime"), [".ts"]),
].filter(
	(f) =>
		!f.endsWith(".d.ts") && !f.endsWith("/protocol.ts") && !f.endsWith("\\protocol.ts") && !f.endsWith("ws-refusal.ts"),
);

const WEB_FILES = walkFiles(join(ROOT, "web", "src"), [".ts", ".tsx"]).filter(
	(f) => !f.endsWith(".d.ts") && !f.endsWith("/types.ts") && !f.endsWith("\\types.ts"),
);

const backendUsage = collectWireUsage(BACKEND_FILES);
const webUsage = collectWireUsage(WEB_FILES);

/**
 * 已知「协议与前端仍在、但后端不再直接发出」的存量 `ServerMessage`（棘轮：只许变短）。
 * 均来自 0.123 快照驱动重写前的增量帧，当前保留作协议兼容。
 */
const KNOWN_SERVER_NOT_EMITTED: Record<string, string> = {
	subagent_handoff: "旧版子代理交接通知帧，内核尚未重新发出",
	tool_delta: "旧版工具流式增量帧，重写后改由 snapshot 下发工具运行态",
	tool_status: "旧版工具状态帧，重写后改由 snapshot 下发工具状态",
};

/** 已知「前端未消费」的存量 `ServerMessage`（当前为 0，保持为空）。 */
const KNOWN_SERVER_NOT_HANDLED: Record<string, string> = {};

/** 已知「后端未派发」的存量 `ClientMessage`（棘轮：只许变短）。 */
const KNOWN_CLIENT_NOT_DISPATCHED: Record<string, string> = {
	remote_ssh_trust_host_result: "实际是服务端发回前端的结果帧，protocol.ts 误同时列在 ClientMessage",
};

/** 已知「前端不再发送、但后端仍保留派发兼容」的存量 `ClientMessage`（棘轮：只许变短）。 */
const KNOWN_CLIENT_NOT_SENT: Record<string, string> = {
	dsh_preset_list: "旧 dsh 引擎预设查询，dsh 已摘除后仅留后端兼容入口",
	fetch_mcp_market: "旧 MCP 市场拉取帧，前端已改走其他链路",
	fetch_skill_market: "旧技能市场拉取帧，前端已改走其他链路",
	install_skill: "旧技能安装帧，前端已改走其他链路",
	remote_ssh_trust_host_result: "实际是服务端发回前端的结果帧，误同时列在 ClientMessage",
	start_bg_script: "旧后台脚本启动帧，当前前端不再发送",
	uninstall_skill: "旧技能卸载帧，前端已改走其他链路",
	plan_update: "计划更新由后端/agent 工具链路驱动，前端不主动发送 ClientMessage",
	plan_step_add: "计划步骤追加由后端/agent 工具链路驱动，前端不主动发送 ClientMessage",
	plan_clean_handoff: "计划交接清理由后端/agent 工具链路驱动，前端不主动发送 ClientMessage",
};

describe("双向 WS 协议帧接线守卫（#1052 B5）", () => {
	it("从 protocol.ts 抽取出的协议帧规模正常（防守卫空转）", () => {
		expect(SERVER_TYPES.length).toBeGreaterThanOrEqual(100);
		expect(CLIENT_TYPES.length).toBeGreaterThanOrEqual(200);
		expect(backendUsage.constructed.size).toBeGreaterThanOrEqual(100);
		expect(webUsage.constructed.size).toBeGreaterThanOrEqual(200);
	});

	it("每个 ServerMessage 后端都有真实发出点（防前端 handler 永远空等，如 #1049）", () => {
		const missing = SERVER_TYPES.filter(
			(type) => !backendUsage.constructed.has(type) && !(type in KNOWN_SERVER_NOT_EMITTED),
		);
		expect(
			missing,
			`以下 ServerMessage 在后端（ws-refusal 之外）没有任何 { type: "..." } 发出点：${missing.join(", ")}`,
		).toEqual([]);
	});

	it("每个 ServerMessage 前端都有消费分支（防后端发了前端不接）", () => {
		const missing = SERVER_TYPES.filter((type) => !webUsage.handled.has(type) && !(type in KNOWN_SERVER_NOT_HANDLED));
		expect(missing, `以下 ServerMessage 在 web/src/ 里没有任何消费分支：${missing.join(", ")}`).toEqual([]);
	});

	it("每个 ClientMessage 后端都有派发分支（防前端发了后端静默丢弃）", () => {
		const missing = CLIENT_TYPES.filter(
			(type) => !backendUsage.handled.has(type) && !(type in KNOWN_CLIENT_NOT_DISPATCHED),
		);
		expect(missing, `以下 ClientMessage 在后端没有任何派发分支：${missing.join(", ")}`).toEqual([]);
	});

	it("每个 ClientMessage 前端都有发送构造（防协议堆积僵尸命令）", () => {
		const missing = CLIENT_TYPES.filter((type) => !webUsage.constructed.has(type) && !(type in KNOWN_CLIENT_NOT_SENT));
		expect(
			missing,
			`以下 ClientMessage 在 web/src/ 里没有任何 { type: "..." } 发送构造：${missing.join(", ")}`,
		).toEqual([]);
	});

	it("棘轮表没有陈旧条目（补接或清理后必须同步删表）", () => {
		const serverSet = new Set(SERVER_TYPES);
		const clientSet = new Set(CLIENT_TYPES);

		const staleServerNotEmitted = Object.keys(KNOWN_SERVER_NOT_EMITTED).filter(
			(t) => !serverSet.has(t) || backendUsage.constructed.has(t),
		);
		const staleServerNotHandled = Object.keys(KNOWN_SERVER_NOT_HANDLED).filter(
			(t) => !serverSet.has(t) || webUsage.handled.has(t),
		);
		const staleClientNotDispatched = Object.keys(KNOWN_CLIENT_NOT_DISPATCHED).filter(
			(t) => !clientSet.has(t) || backendUsage.handled.has(t),
		);
		const staleClientNotSent = Object.keys(KNOWN_CLIENT_NOT_SENT).filter(
			(t) => !clientSet.has(t) || webUsage.constructed.has(t),
		);

		expect(staleServerNotEmitted, "KNOWN_SERVER_NOT_EMITTED 存在已修复或已删除条目").toEqual([]);
		expect(staleServerNotHandled, "KNOWN_SERVER_NOT_HANDLED 存在已修复或已删除条目").toEqual([]);
		expect(staleClientNotDispatched, "KNOWN_CLIENT_NOT_DISPATCHED 存在已修复或已删除条目").toEqual([]);
		expect(staleClientNotSent, "KNOWN_CLIENT_NOT_SENT 存在已修复或已删除条目").toEqual([]);
	});
});
