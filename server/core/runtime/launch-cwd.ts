/**
 * Responsibility: `conversation` 工具边的启动目录归一化与存在性校验（#1200）。
 * Invariants: 只在工具边拒绝坏 cwd、不启动子代理；省略 cwd 时原样回落父对话的
 *   ctx.cwd（既有设计），不做 stat —— 会话自身的 cwd 由会话创建路径负责。
 *   相对路径按 ctx.cwd 解析；ctx 缺失（运行时 ctx 为 undefined）时，凡需要父
 *   cwd 的情形（相对路径、省略 cwd 回落）一律以含 "cwd" 的回执拒绝、不启动，
 *   绝不抛错、绝不退回进程 cwd；绝对路径不依赖 ctx，照常 stat 校验。
 * Note: 本 helper 是工具边策略；若维护者希望原生 spawn 也走同一校验，应在此处扩展，
 *   而不是把 stat 塞进会话核心。
 */
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pick, type ServerLang } from "./i18n.js";

export type LaunchCwdVerdict = { cwd: string } | { error: string };

/**
 * 解析一次启动的生效 cwd。
 * @param requested 显式给的 cwd（单项或顶层回落合成后传入）；`undefined` 表示省略。
 * @param ctxCwd 父对话（调用方会话）的 cwd，相对路径的解析基准。
 * @param label 与其它 spawn 校验同一形状的任务标签，如 `[key]` / `[task 2]`。
 */
export function resolveLaunchCwd(args: {
	requested: string | undefined;
	ctxCwd: string | undefined;
	lang: ServerLang;
	label: string;
}): LaunchCwdVerdict {
	const { requested, ctxCwd, lang, label } = args;
	// ctx 运行时可能整体缺失（工具面契约说 string，旧桥接写法会传 undefined ctx）：
	// 缺失/空白一律视为无父 cwd，由下面需要父 cwd 的分支以回执拒绝，而不是在此抛错。
	const ctxBase = typeof ctxCwd === "string" && ctxCwd.trim() ? ctxCwd : undefined;
	const unavailable = (requestedDisplay: string): LaunchCwdVerdict => ({
		error: pick(
			lang,
			`${label} 的 cwd 不可用：请求 "${requestedDisplay}"（生效路径 "unavailable"：父对话未提供 cwd），已拒绝启动。请显式给出真实的 cwd，或在有父对话 cwd 的上下文中派单。`,
			`${label} requests an unusable cwd: requested "${requestedDisplay}" (effective path "unavailable": no parent cwd was provided); launch refused. Pass an explicit real cwd, or dispatch from a context that has a parent cwd.`,
			"subagents.spawn.cwd.unavailable",
			{ label, requested: requestedDisplay, effective: "unavailable" },
		),
	});
	if (requested === undefined) {
		// 省略 cwd：回落设计不变，生效值就是父对话 cwd（不 stat，见文件头说明）；
		// 父 cwd 缺失时无可回落，以 cwd 回执拒绝（旧 #1111 回归标记靠这句 cwd 断言）。
		return ctxBase !== undefined ? { cwd: ctxBase } : unavailable("<omitted>");
	}
	const trimmed = requested.trim();
	if (!trimmed) {
		return {
			error: pick(
				lang,
				`${label} 的 cwd 为空：省略 cwd 可使用父对话的目录，显式给出时必须是真实目录。`,
				`${label} has an empty cwd: omit cwd to use the parent conversation's directory; an explicit cwd must be a real directory.`,
				"subagents.spawn.cwd.empty",
				{ label },
			),
		};
	}
	// 相对路径没有解析基准就拒绝（不猜进程 cwd）；绝对路径不依赖 ctx。
	if (!isAbsolute(trimmed) && ctxBase === undefined) return unavailable(requested);
	const effective = isAbsolute(trimmed) ? trimmed : resolve(ctxBase as string, trimmed);
	let isDirectory = false;
	try {
		isDirectory = statSync(effective).isDirectory();
	} catch {
		isDirectory = false;
	}
	if (!isDirectory) {
		return {
			error: pick(
				lang,
				`${label} 请求的 cwd 不可用：请求 "${requested}"（生效路径 "${effective}"）不是已存在的目录，已拒绝启动。用 conversation(action="templates") 之外的方式先确认目录存在，或省略 cwd 使用父对话目录。`,
				`${label} requests an unusable cwd: requested "${requested}" (effective path "${effective}") is not an existing directory; launch refused. Confirm the directory exists first, or omit cwd to use the parent conversation's directory.`,
				"subagents.spawn.cwd.unusable",
				{ label, requested, effective },
			),
		};
	}
	return { cwd: effective };
}
