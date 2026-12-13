/**
 * 宿主外部工具的结构化窄口（零依赖旧 pi 引擎的 `server/core/runtime/`）。
 *
 * 单独成文件是为了让 `keel-host-tools.ts` 能引用它而不反向依赖驱动（避免循环 import）。
 * 对外仍从 `keel-driver.ts` re-export，调用方路径不变。
 */
export interface KeelExternalTool {
	readonly pluginId?: string;
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	readonly promptGuidelines?: readonly string[];
	readonly parameters?: Record<string, unknown>;
	readonly namespace?: { readonly name: string };
	readonly exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
}
