/**
 * 内核错误的具名类型（不变量 5：失败闭合、禁止静默降级）。
 *
 * 为什么需要具名类：宿主渲染错误、决定「能否重试 / 是否该提示开终端」时不能靠字符串匹配。
 * 每条错误带稳定的 `code`（`missing_service` / `missing_backend`），宿主可 switch。
 *
 * 边界：只描述**启动/装配期**的缺失（服务没装、后端没装）。运行期工具失败走 `ToolResult.isError`，
 * 转录版本不匹配走 `UnsupportedTranscriptVersionError`（`runtime/transcript.ts`）。
 */
import { KEEL_PORTS } from "../ports.js";

/** 执行载体类服务（来自端口清单，不另写一份）：缺它们 = 缺「能干活的后端」，不是普通服务缺失。 */
export const BACKEND_SERVICE_KEYS: readonly string[] = KEEL_PORTS.filter(
	(port) => port.id === "executionBackend",
).flatMap((port) => port.serviceKeys);

export interface MissingServiceDetail {
	/** 依赖它的插件（装配期）或所在作用域（运行期）。 */
	readonly pluginId?: string;
	readonly scopeId?: string;
	/** 覆盖默认措辞（用于「声明了却没 provide」这类非「缺失」的装配破坏）。 */
	readonly reason?: string;
}

export class MissingServiceError extends Error {
	readonly code: "missing_service" | "missing_backend" = "missing_service";
	readonly service: string;
	readonly pluginId?: string;
	readonly scopeId?: string;

	constructor(service: string, detail: MissingServiceDetail = {}) {
		const who = detail.pluginId ? `plugin "${detail.pluginId}"` : `scope "${detail.scopeId ?? "unknown"}"`;
		super(`Service "${service}" ${detail.reason ?? `is not available (required by ${who})`}`);
		this.name = "MissingServiceError";
		this.service = service;
		this.pluginId = detail.pluginId;
		this.scopeId = detail.scopeId;
	}
}

/**
 * 缺执行后端：`execBackend` 这类端口服务没人提供（Profile 少装/被禁用），或作用域里已被回收。
 * 与普通服务缺失分开，是因为处置方式不同：这是「引擎没有执行力」，要提示宿主换后端或关掉相关工具。
 */
export class MissingBackendError extends MissingServiceError {
	override readonly code = "missing_backend" as const;
	readonly backend: string;

	constructor(backend: string, detail: MissingServiceDetail = {}) {
		super(backend, detail);
		this.name = "MissingBackendError";
		this.backend = backend;
	}
}

/** 端口服务缺失时按载体/普通服务分流，装配期与运行期共用同一条判据。 */
export function missingServiceError(service: string, detail: MissingServiceDetail = {}): MissingServiceError {
	return BACKEND_SERVICE_KEYS.includes(service)
		? new MissingBackendError(service, detail)
		: new MissingServiceError(service, detail);
}

/**
 * 沙盒里**没有 OS 隔离执行载体**时的拒绝（`docs/architecture-sandbox.md`：
 * 「没有操作系统隔离后端时，不允许通过宿主 shell、解释器、任意代码执行副作用」）。
 *
 * 为什么不返回 exitCode≠0：那会被模型当成"命令跑失败了"，于是它可能换个命令再试；
 * 具名错误让上层能明确说「这个工作区不允许执行」，而不是"执行失败"。
 */
export class SandboxExecRefusedError extends Error {
	readonly code = "sandbox_exec_refused";
	readonly cwd: string;

	constructor(cwd: string) {
		super(
			`Refused to execute in sandbox "${cwd}": no OS-isolated execution backend is configured (file tools stay inside the sandbox copy)`,
		);
		this.name = "SandboxExecRefusedError";
		this.cwd = cwd;
	}
}
