import type { CoreEngineExtrasSinks } from "./core/runtime/app/core-engine.js";
import type { EnginePermissionModePort } from "./core/runtime/contracts/engine-extras.js";

/**
 * 宿主侧「引擎专属面」适配器：**结构直通，不重写一行逻辑**。
 *
 * `setClaudePermissionMode` 不属于 pi 引擎（内核 keel 也不认识它）：
 * - `setClaudePermissionMode` = `UniversalSession.setClaudePermissionMode`
 *   （`server/universal/universal-session.ts`），它写的模块级单例在
 *   `server/universal/drivers/claude-code.ts`。
 *
 * 所以这里只做一件事：**把调用按原签名转过去**，外加一道「这条连接跑的不是那个引擎」的可读闸
 * （用用户的 `engine === "claude"` 门控之外的漏网之鱼不该看到静默假成功）。
 * driver 单例、设置落盘与全部出帧都留在宿主那一份实现里。
 */

/** 宿主那份 universal 会话里内核用得到的一个公开方法（claude / codex / durable 共用同一个类）。 */
export interface EnginePermissionModeTarget {
	setClaudePermissionMode(mode: string): Promise<void>;
}

/**
 * 形状判定（与 `asCoreNativeCliTerminals` 同一手法）：**方法齐了才是那个形状**。
 */
function shapeOf<T extends object>(target: unknown, members: readonly (keyof T)[]): T | undefined {
	const candidate = target as Partial<Record<keyof T, unknown>> | undefined;
	if (!candidate) return undefined;
	const ok = members.every((member) => typeof candidate[member] === "function");
	return ok ? (candidate as T) : undefined;
}

const PERMISSION_MODE_MEMBERS = [
	"setClaudePermissionMode",
] as const satisfies readonly (keyof EnginePermissionModeTarget)[];

/** 权限模式面要拼的两件事：这条连接的引擎名 + 那个会话对象。 */
export interface CoreEnginePermissionSinks extends CoreEngineExtrasSinks {
	engine(): string;
	/** 这条连接在 universal 引擎（claude）上的会话（`UniversalAgentService.get(clientId)`）。 */
	session(): unknown;
}

const CLAUDE_ENGINE = "claude";

/** 引擎不对时的可读错：说清「这口能力属于哪个引擎」「现在这条连接是哪个引擎」。 */
function engineMismatch(what: string, expected: string, actual: string): Error {
	return new Error(`${what} is only available on the ${expected} engine: this connection runs the "${actual}" engine`);
}

/** 服务实例不在时的可读错：不是「成功但没反应」，而是明说进程里没有那一份实现。 */
function noSession(what: string, expected: string): Error {
	return new Error(`${what} is unavailable: this process has no live ${expected} session for this client`);
}

/**
 * 引擎自带权限模式：一个方法直接转给 `UniversalSession.setClaudePermissionMode`。
 *
 * 未知模式只发 warning notice、设置未改 —— 那是宿主那份实现的口径，这里不改写。
 * 非 claude 引擎（codex / durable 也共用 `UniversalSession`，但 driver 没有 `permissionModeOptions`）
 * 一律回可读错：静默成功会让人以为权限档位真改了。
 */
export function createCoreEnginePermissionMode(sinks: CoreEnginePermissionSinks): EnginePermissionModePort {
	const target = (): EnginePermissionModeTarget => {
		const engine = sinks.engine();
		if (engine !== CLAUDE_ENGINE) throw engineMismatch("setClaudePermissionMode", CLAUDE_ENGINE, engine);
		const session = shapeOf<EnginePermissionModeTarget>(sinks.session(), PERMISSION_MODE_MEMBERS);
		if (!session) throw noSession("setClaudePermissionMode", CLAUDE_ENGINE);
		return session;
	};

	return {
		setMode(mode: string): Promise<void> {
			return target().setClaudePermissionMode(mode);
		},
	};
}
