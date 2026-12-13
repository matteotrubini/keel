/**
 * 审批桥：把内核审批中间件的「要不要问 / 等谁回答」翻译成宿主的审批弹窗。
 *
 * 责任：一次工具调用的审批生命周期——发请求、挂起、收回执、中止、驱动销毁时统一拒绝。
 * 为什么独立成模块：这段是驱动里最容易写错的地方（挂起 promise 不清理会泄漏，abort 与回执竞态会永久卡住一轮），
 * 抽出来后不启动会话也能直测（守卫：`tests/unit/keel-approval-bridge.test.ts`）。
 *
 * 边界：不决定「该不该审批」（那是内核 `isReadOnlyTool` + 宿主设置的事），也不渲染 UI；
 * 宿主 sink 没准备好时按「放行」处理，绝不静默阻塞。
 */
import { randomUUID } from "node:crypto";
import type { ApprovalDecision } from "../../keel-engine/src/index.js";
import type { AgentEventSink } from "../universal/driver-base.js";

export interface ApprovalBridgeOptions {
	/** 当前生效的宿主 sink（会话接入 / 断开时变）。 */
	readonly sink: () => AgentEventSink | null;
	/** 审批总开关（`toolApprovalEnabled === false` 时不问）。 */
	readonly enabled: () => boolean;
	/** 请求 id 工厂（测试注入固定值即可复现顺序）。 */
	readonly newRequestId?: () => string;
}

export type ApprovalReply = "approve" | "edit" | "deny";

export class ApprovalBridge {
	private readonly pending = new Map<string, (decision: ApprovalDecision) => void>();
	private readonly options: ApprovalBridgeOptions;

	constructor(options: ApprovalBridgeOptions) {
		this.options = options;
	}

	/** 待决请求数（诊断 / 泄漏断言用）。 */
	get pendingCount(): number {
		return this.pending.size;
	}

	/** 内核审批中间件的 `decide`：同步返回结论，或挂起等宿主回执。 */
	decide = (call: {
		readonly tool: { readonly name: string };
		readonly args: Record<string, unknown>;
	}): ApprovalDecision | Promise<ApprovalDecision> => {
		if (!this.options.enabled()) return "allow";
		const sink = this.options.sink();
		if (!sink?.supportsApproval || !sink.onApprovalRequest) return "allow";

		const requestId = (this.options.newRequestId ?? randomUUID)();
		const signal = (call as { readonly signal?: AbortSignal }).signal;
		return new Promise<ApprovalDecision>((resolve) => {
			const settle = (decision: ApprovalDecision) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(decision);
			};
			const onAbort = () => {
				this.pending.delete(requestId);
				resolve({ allow: false, reason: "Aborted" });
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(requestId, settle);
			// 参数要在这一刻拍快照：等用户点按钮期间工具参数可能被审批编辑改写。
			sink.onApprovalRequest!(requestId, call.tool.name, { ...call.args });
		});
	};

	/** 宿主回执。返回 `false` 表示请求已不在待决集合（已超时 / 已中止 / 已销毁），调用方应忽略。 */
	respond(requestId: string, reply: ApprovalReply, editedParams?: Record<string, unknown>, reason?: string): boolean {
		const resolver = this.pending.get(requestId);
		if (!resolver) return false;
		this.pending.delete(requestId);
		if (reply === "approve") resolver("allow");
		else if (reply === "edit") resolver({ allow: true, ...(editedParams ? { editedArgs: editedParams } : {}) });
		else resolver({ allow: false, reason });
		return true;
	}

	/** 会话中止 / 驱动销毁：所有待决请求一次拒绝，避免挂起的 promise 泄漏。 */
	cancelAll(reason: string): void {
		for (const [, resolve] of this.pending) resolve({ allow: false, reason });
		this.pending.clear();
	}
}
