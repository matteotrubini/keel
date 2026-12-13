import type { BotToolFace } from "../core/runtime/contracts/bots.js";
import { getBotChatExecutionCapability, refreshBotChatMemory } from "./bot-chat.js";
import { getBotExecution, isBotExecutionRegistered, type BotExecutionCapability } from "./bot-execution.js";
import { makeDeviceCollabTool } from "./collab-tool.js";
import { makeBotMemoryTool } from "../bot-memory-tool.js";

function faceForCapability(capability: BotExecutionCapability, includeCollab: boolean): BotToolFace {
	return {
		allows(name) {
			// 撤销后的执行一律拒绝（与老实现的 `assertActive()` 同一效果，只是从「抛」改成「false」：
			// 门禁正在算整张工具表，一条过期执行不该把整次开会话打断）。
			try {
				capability.assertActive();
			} catch {
				return false;
			}
			return capability.allowsToolRegistration(name);
		},
		tools() {
			// 记忆工具只对**有独立记忆目录**的 Bot 执行注册（普通会话与子代理不共享这份私产）；
			// 是否真的活跃仍由白名单 `allows()` 裁定（Bot 的 `tools` 里没有 `memory` 就不会被激活）。
			const memory = capability.memoryRoot
				? makeBotMemoryTool({
						root: capability.memoryRoot,
						botId: capability.bot.id,
						...(capability.memoryQuota ? { quota: capability.memoryQuota } : {}),
						onChanged: () => {
							void refreshBotChatMemory(capability.bot.id);
						},
					})
				: undefined;
			return [...(memory ? [memory] : []), ...(includeCollab ? [makeDeviceCollabTool()] : [])];
		},
	};
}

/**
 * Bot 执行与私聊的工具面（白名单 + 专属工具）：
 * - 设备任务（`device-task-*`）按 `clientId` 解析，挂载 `memory` + `device_collab`；
 * - Bot 私聊按 `botId` 解析，执行同一套 `allowsToolRegistration` 白名单，只挂载 `memory`（无群协作工具）。
 */
export function deviceTaskToolFace(input: { clientId: string; botId?: string }): BotToolFace | undefined {
	// 先判注册再取：`getBotExecution` 对 `device-task-*` 未注册是**抛**（fail-closed），
	// 而这里要回答的是「是不是 Bot 执行」，不是「这执行还活着吗」。
	if (isBotExecutionRegistered(input.clientId)) {
		const capability = getBotExecution(input.clientId);
		return capability ? faceForCapability(capability, true) : undefined;
	}
	if (input.botId) {
		const capability = getBotChatExecutionCapability(input.botId);
		return capability ? faceForCapability(capability, false) : undefined;
	}
	return undefined;
}
