/**
 * 引擎专属面的窄口：引擎自带的权限模式 1 个。
 *
 * `setClaudePermissionMode` 不是本引擎（pi / keel）的语义，所以内核不实现它，只转发：
 * 写的是 `server/universal/drivers/claude-code.ts` 的模块级单例（pi / codex / durable 没这个 driver）。
 *
 * 内核**不认识** driver 单例，也**不拼第二份帧**：
 * 宿主实现自己 `emit`（`claude_permission` / notice），
 * 内核只把调用转过去。签名与宿主现有方法逐字对齐（映射见 `server/core-engine-extras-adapter.ts`）。
 */

/**
 * 引擎自带的权限模式（宿主 `UniversalSession.setClaudePermissionMode`，`UniversalAgentService.get(clientId)` 那个会话）。
 *
 * 老实现三件事全在宿主：校验模式是否属于 driver 的 `permissionModeOptions()`、写 driver 的模块级单例、
 * 落设置（`claudePermissionMode`）+ 推 `claude_permission` 帧。内核只转发一个模式名。
 */
export interface EnginePermissionModePort {
	/** 宿主 `UniversalSession.setClaudePermissionMode(mode)`：未知模式只发 warning notice，默认值不改。 */
	setMode(mode: string): Promise<void>;
}
