import type { CleanupFn, PluginDef } from "../kernel/types.js";
import type { CoreContentBlock, ModelTransport, ToolSchema } from "../transport/types.js";

export type ToolExposure = "direct" | "deferred" | "codemode" | "hidden";

/**
 * 工具的结构化能力声明（不变量：权限按「能力 × 资源」建模，不按工具名）。
 * 内建工具必须声明；外部工具（MCP / 宿主）行为不在引擎里，仍用 `readOnly` 这一外部声明。
 */
export type ToolCapability = "fs:read" | "fs:write" | "exec" | "net" | "spawn";

/** 有副作用的能力：出现任一即不是只读工具。`net` 只是读网络，允许在只读模式出现。 */
const MUTATING_CAPABILITIES: readonly ToolCapability[] = ["fs:write", "exec", "spawn"];

/**
 * 只读判定的**唯一实现**：声明了 `capabilities` 就按能力算（结构化，改不动声明就改不了行为），
 * 否则退回外部的 `readOnly` 声明（MCP 服务端自述 / 宿主工具）。
 */
export function isReadOnlyTool(def: Pick<ToolDef, "capabilities" | "readOnly">): boolean {
	if (def.capabilities) return !def.capabilities.some((cap) => MUTATING_CAPABILITIES.includes(cap));
	return def.readOnly === true;
}

export interface ToolResult {
	readonly content: readonly CoreContentBlock[];
	readonly isError?: boolean;
	readonly details?: unknown;
}

export interface ToolExecContext {
	readonly sessionId: string;
	readonly callId: string;
	readonly signal: AbortSignal;
}

export interface ToolDef<TArgs extends Record<string, unknown> = Record<string, unknown>> {
	readonly name: string;
	readonly namespace?: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	/** 内建工具的行为声明（`[]` = 无副作用）；外部工具可省略，改用 `readOnly`。 */
	readonly capabilities?: readonly ToolCapability[];
	/** 仅外部工具使用：服务端/宿主自述的只读性；内建工具一律用 `capabilities`。 */
	readonly readOnly?: boolean;
	readonly defaultExposure?: ToolExposure;
	readonly promptGuideline?: string;
	execute(args: TArgs, ctx: ToolExecContext): Promise<ToolResult>;
}

export interface ToolCallContext {
	readonly tool: ToolDef;
	readonly callId: string;
	args: Record<string, unknown>;
	readonly sessionId: string;
	readonly signal: AbortSignal;
}

export type ToolMiddleware = (call: ToolCallContext, next: () => Promise<ToolResult>) => Promise<ToolResult>;

export interface ToolPolicy {
	/** 显式要求必须存在的工具名（strict fail-fast：任意缺失立即抛 MissingToolError）。 */
	readonly required?: readonly string[];
	/** 白名单：提供时仅允许这些工具；同样受 strict 校验。 */
	readonly allow?: readonly string[];
	/** 黑名单：从活跃集中减掉的工具名。 */
	readonly disabled?: readonly string[];
	/** 按需加载名单：在未进入 `promoted` 前不内联声明进模型上下文（可通过 `tool_search` 激活）。 */
	readonly onDemand?: readonly string[];
	/** 按需激活的 deferred 工具名（例如由 tool_search 动态提升）。 */
	readonly promoted?: readonly string[];
	/** 仅允许 readOnly 工具（例如 plan 模式）。 */
	readonly readOnlyOnly?: boolean;
	/** 纯代码模式（`codemodeMode === "only"`）：隐藏常规内联工具，强制通过 `codemode` 沙箱脚本调用。 */
	readonly codemodeOnly?: boolean;
}

export interface ResolvedToolSet {
	readonly tools: readonly ToolDef[];
	readonly schemas: readonly ToolSchema[];
	readonly guidelines: readonly string[];
}

export class MissingToolError extends Error {
	readonly code = "missing_tool";
	readonly missing: readonly string[];

	constructor(missing: readonly string[]) {
		super(`Required tool(s) not registered in ToolRegistry: ${missing.join(", ")}`);
		this.name = "MissingToolError";
		this.missing = missing;
	}
}

export function textResult(text: string, isError = false, details?: unknown): ToolResult {
	return {
		content: [{ type: "text", text }],
		...(isError ? { isError: true } : {}),
		...(details !== undefined ? { details } : {}),
	};
}

/**
 * 工具注册表与中间件洋葱链：
 * - 注册即返回 dispose（配合 ctx.effect 自动卸载）；
 * - 支持 direct / deferred / codemode / hidden 暴露分级；
 * - 严格校验（strict fail-fast）：声明需要但未注册的工具立即抛 MissingToolError。
 */
export class ToolRegistry {
	private readonly defs = new Map<string, ToolDef>();
	private readonly middlewares: ToolMiddleware[] = [];

	register(def: ToolDef): CleanupFn {
		if (!def.name.trim()) throw new Error("Tool name must be non-empty");
		if (this.defs.has(def.name)) {
			throw new Error(`Duplicate tool registration: "${def.name}"`);
		}
		this.defs.set(def.name, def);
		return () => {
			if (this.defs.get(def.name) === def) {
				this.defs.delete(def.name);
			}
		};
	}

	use(middleware: ToolMiddleware): CleanupFn {
		this.middlewares.push(middleware);
		return () => {
			const idx = this.middlewares.indexOf(middleware);
			if (idx >= 0) this.middlewares.splice(idx, 1);
		};
	}

	get(name: string): ToolDef | undefined {
		return this.defs.get(name);
	}

	listAll(): readonly ToolDef[] {
		return [...this.defs.values()];
	}

	resolveActive(policy: ToolPolicy = {}): ResolvedToolSet {
		const missing: string[] = [];
		const checkExists = (names?: readonly string[]) => {
			for (const name of names ?? []) {
				if (!this.defs.has(name) && !missing.includes(name)) {
					missing.push(name);
				}
			}
		};
		checkExists(policy.required);
		checkExists(policy.allow);
		if (missing.length > 0) {
			throw new MissingToolError(missing);
		}

		const allowSet = policy.allow ? new Set(policy.allow) : null;
		const disabledSet = new Set(policy.disabled ?? []);
		const onDemandSet = new Set(policy.onDemand ?? []);
		const promotedSet = new Set(policy.promoted ?? []);

		const tools: ToolDef[] = [];
		const schemas: ToolSchema[] = [];
		const guidelines: string[] = [];

		for (const def of this.defs.values()) {
			if (allowSet && !allowSet.has(def.name)) continue;
			if (disabledSet.has(def.name)) continue;
			if (policy.readOnlyOnly && !isReadOnlyTool(def)) continue;
			if (policy.codemodeOnly && def.name !== "codemode" && def.name !== "tool_search") continue;

			const exposure = def.defaultExposure ?? "direct";
			if (exposure === "hidden") continue;
			if ((exposure === "deferred" || exposure === "codemode") && !promotedSet.has(def.name)) {
				continue;
			}
			if (onDemandSet.has(def.name) && !promotedSet.has(def.name)) {
				continue;
			}

			tools.push(def);
			schemas.push({
				name: def.name,
				description: def.description,
				parameters: def.parameters,
			});
			if (def.promptGuideline?.trim()) {
				guidelines.push(def.promptGuideline.trim());
			}
		}

		return { tools, schemas, guidelines };
	}

	async execute(
		input: {
			name: string;
			callId: string;
			args: Record<string, unknown>;
			sessionId: string;
			signal: AbortSignal;
		},
		transport?: ModelTransport,
	): Promise<ToolResult> {
		const def = this.defs.get(input.name);
		if (!def) {
			return textResult(`Tool not found: ${input.name}`, true);
		}

		let validatedArgs = input.args;
		if (transport) {
			try {
				validatedArgs = transport.validateToolArgs(
					{ name: def.name, description: def.description, parameters: def.parameters },
					input.callId,
					input.args,
				);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textResult(`Invalid arguments for tool "${def.name}": ${msg}`, true);
			}
		}

		const callCtx: ToolCallContext = {
			tool: def,
			callId: input.callId,
			args: validatedArgs,
			sessionId: input.sessionId,
			signal: input.signal,
		};

		const chain = [...this.middlewares];
		let idx = 0;
		const dispatch = async (): Promise<ToolResult> => {
			if (idx < chain.length) {
				const mw = chain[idx++]!;
				return mw(callCtx, dispatch);
			}
			return def.execute(callCtx.args, {
				sessionId: input.sessionId,
				callId: input.callId,
				signal: input.signal,
			});
		};

		try {
			return await dispatch();
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return textResult(`Tool "${def.name}" failed: ${msg}`, true);
		}
	}
}

export function createToolRegistryPlugin(): PluginDef {
	return {
		id: "core-tools",
		description: "ToolRegistry service with strict resolution and middleware chain",
		provides: ["tools"],
		apply(ctx) {
			ctx.provide("tools", new ToolRegistry());
		},
	};
}
