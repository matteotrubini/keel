/**
 * 宿主工具的挂载点：`lsp` / `agent_bot` / `schedule` / `present_files` / `skill`。
 *
 * 这些工具的共同点是**定义归宿主、内核只挂载**：语言服务器子进程、Bot 草案仓库、调度存储、
 * 文件落盘、技能目录全在宿主叶子，内核不 spawn、不落盘。挂载规则（哪种对话该有哪一个）
 * 也只在这里写一次，`engine-sessions` 只负责把上下文递进来——散在开会话那一段里
 * 就没人能一眼答「子代理为什么没有它」。
 */
import type { Conversation } from "../kernel/conversation/index.js";
import type { LspPort } from "../contracts/lsp.js";
import type { HostToolAskApproval, HostToolMountContext, HostToolPorts } from "../contracts/host-tools.js";
import type { PageCallFn } from "../contracts/page.js";
import type { PhoneCallFn } from "../contracts/phone.js";

export interface HostToolMounts {
	conv: Conversation;
	lsp?: LspPort;
	hostTools?: HostToolPorts;
	/** `agent_bot` 的定义（宿主 `BotChatPort.creationTool`）；缺省 = 不挂。 */
	agentBotTool?: () => unknown;
	/** Bot 私聊 / Bot 执行（`botFaceOf`）：这些会话不挂 `agent_bot` 与调度/呈现类工具。 */
	isBotFace: boolean;
	lang(): string;
	/** 页内操作回调（与 `browser_page` 共用）：宿主的两件浏览器工具要它才建得出来。 */
	pageCall?: PageCallFn;
	/** 手机操控的发起端（与 UI 桥的挂起表同一份）；缺省 = 不挂 `phone`。 */
	phoneCall?: PhoneCallFn;
	/** 沙盒写回 / 销毁的审批口（内核审批队列）；缺省 = 宿主自己决定不弹。 */
	askApproval?: HostToolAskApproval;
}

/**
 * 宿主工具的挂载上下文（工具与「每轮提醒」共用同一份形状）：只装对话元数据，不碰 IO。
 *
 * 为什么要抽出来：`claim_files`（工具）与 `claimReminder`（每轮提醒）是同一张认领表的两端，
 * 分在两处各拼一份 ctx 只会慢慢长歪（少个 `botId`、`sessionFile` 变成值而不是取数函数）。
 */
export function hostToolMountContext(input: {
	conv: Conversation;
	lang(): string;
	askApproval?: HostToolAskApproval;
}): HostToolMountContext {
	const { conv } = input;
	return {
		clientId: conv.meta.clientId,
		cwd: conv.meta.cwd,
		conversationId: conv.id,
		...(conv.meta.botId ? { botId: conv.meta.botId } : {}),
		// 转录地址延迟读：开会话那一刻 `meta.sessionFile` 可能还没分配。
		sessionFile: () => conv.meta.sessionFile,
		lang: input.lang,
		...(input.askApproval ? { askApproval: input.askApproval } : {}),
	};
}

/** 返回该对话应该挂上的宿主工具定义（数组元素走 `unknown`：形状由 SDK 保证）。 */
export function hostOwnedToolsOf(mounts: HostToolMounts): unknown[] {
	const { conv } = mounts;
	const tools: unknown[] = [];

	/**
	 * `lsp`：要拉起语言服务器子进程，所以定义归宿主；给了就进同一个模式门控数组，
	 * 没给（缺省 = 能力未接）就一条也不注册。
	 */
	const makeLspTool = mounts.lsp?.tool;
	if (makeLspTool) tools.push(makeLspTool({ cwd: conv.meta.cwd, lang: mounts.lang }));

	const ctx = hostToolMountContext({ conv, lang: mounts.lang, askApproval: mounts.askApproval });

	/**
	 * 对话级工具（子代理也要）：并行认领表与画布编辑。子代理正是「并行跑」的那批，
	 * 最需要认领；画布编辑只看 cwd。Bot 执行不参与。
	 */
	if (!mounts.isBotFace) {
		const claim = mounts.hostTools?.claimFiles?.({ ...ctx, title: conv.meta.title });
		if (claim) tools.push(claim);
		const canvas = mounts.hostTools?.canvas?.(ctx);
		if (canvas) tools.push(canvas);
		// 取回被外置的工具输出：只读且与会话绑定，子代理的打包外置同样需要这个入口。
		const obsRecall = mounts.hostTools?.obsRecall?.(ctx);
		if (obsRecall) tools.push(obsRecall);
		// 全局持久化记忆：主对话可读写工作区+全局，子代理默认只读检索（Bot 会话走 botFaceOf 的统一工具面）。
		const memory = mounts.hostTools?.memory?.({
			...ctx,
			// 派发出去的工作（子代理 / 派生对话）只能读记忆：它就是「替父对话干活」的那只手。
			...(conv.isRun ? { readOnly: true } : {}),
		});
		if (memory) tools.push(memory);
	}

	// Bot 私聊（有固定私聊会话，非群/设备任务）若在能力范围中勾选了 `schedule`，允许挂载并投回该私聊。
	if (conv.meta.kind === "bot" && conv.meta.botId && !conv.meta.clientId.startsWith("device-task-")) {
		const schedule = mounts.hostTools?.schedule?.(ctx);
		if (schedule) tools.push(schedule);
		return tools;
	}

	// 下面这些都只对普通主对话注册：Bot 执行 / Bot 私聊 / 子代理都不是
	// 稳定的「向谁汇报 / 给谁看」的地址，在那儿注册只会让模型建出一条投不回去的任务。
	if (conv.meta.kind !== "user" || mounts.isBotFace) return tools;

	const botTool = mounts.agentBotTool?.();
	if (botTool) tools.push(botTool);

	for (const make of [mounts.hostTools?.schedule, mounts.hostTools?.presentFiles, mounts.hostTools?.skill]) {
		const tool = make?.(ctx);
		if (tool) tools.push(tool);
	}

	/**
	 * 工作区 / 全局配置 / 整机操控：工作树、沙盒、MCP 配置、手机。它们都**只对普通主对话**注册——
	 * 子代理 / Bot 执行不是稳定的「把工作区切到哪、把哪台手机交给谁」的地址，在那儿注册只会
	 * 让模型做出一件投不回去的破坏性操作。
	 */
	for (const make of [
		mounts.hostTools?.worktree,
		mounts.hostTools?.sandbox,
		mounts.hostTools?.mcpManage,
		mounts.hostTools?.enginePlugin,
	]) {
		const tool = make?.(ctx);
		if (tool) tools.push(tool);
	}

	// 手机操控：定义在宿主，发起端是内核的 UI 桥挂起表（与 `pageCall` 同一手法）。
	const phoneCall = mounts.phoneCall;
	if (phoneCall) {
		const phone = mounts.hostTools?.phone?.(ctx, phoneCall);
		if (phone) tools.push(phone);
	}

	// 浏览器工具：`browser_page` 在内核里（定义也在内核），另两件的定义在宿主，共用同一支 pageCall。
	const pageCall = mounts.pageCall;
	if (pageCall) {
		for (const make of [mounts.hostTools?.browserScript, mounts.hostTools?.browserDesign]) {
			const tool = make?.(ctx, pageCall);
			if (tool) tools.push(tool);
		}
	}

	return tools;
}
