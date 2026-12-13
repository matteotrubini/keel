import { CoreEngineNotReadyError } from "../../contracts/core-engine-errors.js";
import type { EnginePermissionModePort } from "../../contracts/engine-extras.js";

export interface EngineExtrasOptions {
	/** 引擎自带权限模式（宿主 `core-engine-extras-adapter`）；缺省 = 未接，`setClaudePermissionMode` 同步抛。 */
	permissionMode?: () => EnginePermissionModePort | undefined;
}

/** 引擎专属面的 1 个 handler：签名与 `DispatchSession` 的同名成员逐字一致。 */
export interface EngineExtrasHandlers {
	setClaudePermissionMode(mode: string): Promise<void>;
}

/** 端口解析在**调用时**发生：未注入就是同步抛（与 `forkSession` 同一口径，不变成 rejected promise）。 */
function required<T>(port: T | undefined, member: string): T {
	if (!port) throw new CoreEngineNotReadyError(member);
	return port;
}

/**
 * 引擎专属面的 handler：**只有转发**。
 *
 * `setClaudePermissionMode` 不是本引擎的语义（claude driver），所以内核里没有一行 driver 逻辑：
 * 模式校验、设置落盘与全部出帧都在宿主端口后面
 * （`server/universal/universal-session.ts`，由
 * `server/core-engine-extras-adapter.ts` 按结构直通包出来）。
 */
export function createEngineExtrasHandlers(options: EngineExtrasOptions): EngineExtrasHandlers {
	const permission = (): EnginePermissionModePort => required(options.permissionMode?.(), "setClaudePermissionMode");

	return {
		// 同步方法体：端口解析在**调用时**发生（未注入 → 同步抛，不变 rejected promise）。
		setClaudePermissionMode(mode: string): Promise<void> {
			return permission().setMode(mode);
		},
	};
}
