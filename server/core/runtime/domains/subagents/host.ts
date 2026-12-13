import type { SettleWakeReason } from "../../subagent-settle.js";
import type { SubagentEvidenceInput } from "../../subagent-evidence.js";
import type { LedgerEvent, LedgerRunRecord } from "../../subagent-ledger.js";
import type { SubagentSpawnExtra } from "../../subagent-security-gate.js";
import type {
	SubagentCompletionRecord,
	SubagentResumeResult,
	SubagentSnapshot,
	SubagentSteerReceipt,
	SubagentToolHost,
} from "../../subagents.js";
import type { QuestionAnswer, UiQuestion } from "../../protocol.js";
import type { SettleWaitResult, SubagentRegistry } from "./registry.js";

/** 老宿主那串位置参数在这里合成一个对象：漏传任何一项（persist / thinking / isolation / extra）都是静默丢行为。 */
export interface SubagentSpawnSpec {
	prompt: string;
	type: string;
	cwd: string;
	templateName?: string;
	model?: string;
	parentId?: string;
	persist?: boolean;
	thinking?: string;
	notifyOnDone?: boolean | "manual";
	isolation?: string;
	extra?: SubagentSpawnExtra;
	signal?: AbortSignal;
}

/** 模板清单的一行：与设置帧 `subagentTemplates` 同一份数据（叶子只展示这几列）。 */
export interface SubagentTemplateInfo {
	name: string;
	description: string;
	descriptionEn?: string;
	model?: string;
	thinkingLevel?: string;
}

export type SubagentScope = "all" | "subagent" | "persistent";

/**
 * 快照源：账本（`registry`）只有账本字段，转录/输出/用量归会话投影，所以快照得单独注入。
 * `get` 必须同时认对话 id 与执行身份（老树 `getSubagent` 同口径）：工具两处都会传。
 */
export interface SubagentSnapshotSource {
	get(id: string): SubagentSnapshot | undefined;
	list(scope?: SubagentScope): SubagentSnapshot[];
}

export interface SubagentHostInput {
	/** 结算等待单源：谁在跑、什么时候收口只听账本的。 */
	registry: SubagentRegistry;
	snapshots: SubagentSnapshotSource;
	spawn: (spec: SubagentSpawnSpec) => Promise<string>;
	stop: (id: string) => Promise<void>;
	steer: (id: string, message: string) => Promise<SubagentSteerReceipt | void>;
	templates: () => SubagentTemplateInfo[];
	/** 注入但当前没有消费者：本文件实现的成员都不计时（账本自带 `now`）——保留是因为任务规格要求这个入参。 */
	now: () => number;
	/** 宿主所绑定的对话：派发缺省父级、`getActiveConversationId` 都只认它。 */
	selfId?: () => string | undefined;
	/**
	 * 完成登记（证据对账 + 结算 + 父通知）。**不给就整条成员不存在**：
	 * 叶子工具的守卫写的是 `if (!host.completeSubagent) throw …`，
	 * 摆一个会 reject 的桩会让守卫失效、把错误拖到深处才炸（issue #1050）。
	 */
	complete?: (
		convId: string,
		summary: string,
		evidence?: SubagentEvidenceInput,
	) => SubagentCompletionRecord | Promise<SubagentCompletionRecord>;
	/** 运行账本（只有持久化引擎给得出）；不给 = 工具降级为只看活运行。 */
	ledger?: {
		list(opts?: { limit?: number }): Promise<LedgerRunRecord[]>;
		read(runId: string): Promise<LedgerRunRecord | undefined>;
		events(runId: string, limit?: number): Promise<LedgerEvent[]>;
	};
	/** 运行间交接（走跨对话协作的 send 通道）。 */
	handoff?: (fromRunId: string, toRunId: string, payload: string) => Promise<void>;
	/** 续跑（带上下文重派）：只有持久化引擎给得出。 */
	resume?: (selfId: string, runId: string, message?: string) => Promise<SubagentResumeResult>;
	/** 移出一行已结束的子代理（状态校验在工具侧，这里只做动作）。 */
	dismiss?: (
		convId: string,
		opts?: { force?: boolean; includePersisted?: boolean },
	) => Promise<{ ok: boolean; reason?: string }>;
	/**
	 * 请示通道（子代理 ⇄ 父对话）：复用跨对话协作的 request/reply/escalate，
	 * 所以四个成员一起给才有意义——缺一个就等于半条通道。
	 */
	consult?: {
		consultParent(selfId: string, questions: UiQuestion[], signal?: AbortSignal): Promise<unknown>;
		answerConsult(
			selfId: string,
			runId: string,
			requestId: string,
			answers?: QuestionAnswer[],
			message?: string,
		): unknown;
		escalateConsult(selfId: string, runId: string, requestId: string): unknown;
		pending(parentId: string): Array<{ runId: string; requestId: string; questions: UiQuestion[] }>;
	};
}

export function createSubagentToolHost(input: SubagentHostInput): SubagentToolHost {
	const parentIdOf = (snapshot: SubagentSnapshot): string | undefined =>
		snapshot.executionId ? (snapshot.parentExecutionId ?? snapshot.parentId) : snapshot.parentId;

	/** 命令面按对话 id 说话（老树 `subagentCurrentId` 同口径）：工具传下来的是执行身份，先归一。 */
	const convIdOf = (id: string): string => input.snapshots.get(id)?.convId ?? id;

	const belongsTo = (forSelfId: string): ((snapshot: SubagentSnapshot) => boolean) => {
		const index = new Map<string, SubagentSnapshot>();
		for (const snapshot of input.snapshots.list()) {
			index.set(snapshot.convId, snapshot);
			if (snapshot.executionId) index.set(snapshot.executionId, snapshot);
		}
		return (snapshot) => {
			const seen = new Set<string>([snapshot.convId]);
			let parentId = parentIdOf(snapshot);
			while (parentId) {
				if (parentId === forSelfId) return true;
				const parent = index.get(parentId);
				if (!parent) return false;
				if (parent.convId === forSelfId || parent.executionId === forSelfId) return true;
				if (seen.has(parent.convId)) return false;
				seen.add(parent.convId);
				parentId = parentIdOf(parent);
			}
			return false;
		};
	};

	/**
	 * 没实现的成员**一律不出现**（不是"存在但拒绝"）：叶子工具的守卫都写成
	 * `if (!host.xxx) throw new Error("… is unavailable.")`，缺席才会走到那条诚实的错误上；
	 * 桩存在等于把守卫废掉，错误拖到调用深处才炸（issue #1050）。
	 */
	return {
		spawnSubagent: (
			prompt,
			type,
			cwd,
			templateName,
			model,
			parentId,
			persist,
			thinking,
			notifyOnDone,
			isolation,
			extra,
			signal,
		) =>
			input.spawn({
				prompt,
				type,
				cwd,
				templateName,
				model,
				parentId: parentId ?? input.selfId?.(),
				persist,
				thinking,
				notifyOnDone,
				isolation,
				extra,
				signal,
			}),
		getSubagent: (convId) => input.snapshots.get(convId),
		listSubagents: (scope, forSelfId) => {
			const snapshots = input.snapshots.list(scope);
			return forSelfId ? snapshots.filter(belongsTo(forSelfId)) : snapshots;
		},
		steerSubagent: (convId, message) => input.steer(convIdOf(convId), message),
		stopSubagent: (convId) => input.stop(convIdOf(convId)),
		waitForSubagentSettle: async (ids, opts) => wakeReasonOf(await input.registry.waitForSettle(ids, opts)),
		listTemplates: () => input.templates(),
		isTemplateUsable: (name) => input.templates().some((template) => template.name === name),
		getActiveConversationId: () => input.selfId?.(),
		...(input.complete
			? { completeSubagent: (selfId, summary, evidence) => input.complete!(convIdOf(selfId), summary, evidence) }
			: {}),
		...(input.ledger
			? {
					listLedgerRuns: (opts) => input.ledger!.list(opts),
					getLedgerRun: (runId) => input.ledger!.read(runId),
					getLedgerEvents: (runId, limit) => input.ledger!.events(runId, limit),
				}
			: {}),
		...(input.consult
			? {
					consultParent: (selfId: string, questions: UiQuestion[], signal?: AbortSignal) =>
						input.consult!.consultParent(convIdOf(selfId), questions, signal),
					answerConsult: (
						selfId: string,
						runId: string,
						requestId: string,
						answers?: QuestionAnswer[],
						message?: string,
					) => input.consult!.answerConsult(convIdOf(selfId), runId, requestId, answers, message),
					escalateConsult: (selfId: string, runId: string, requestId: string) =>
						input.consult!.escalateConsult(convIdOf(selfId), runId, requestId),
					getPendingConsults: (parentId: string) => input.consult!.pending(parentId),
				}
			: {}),
		...(input.resume
			? { resumeLedgerRun: (selfId, runId, message) => input.resume!(convIdOf(selfId), runId, message) }
			: {}),
		...(input.dismiss ? { dismissSubagent: (convId, opts) => input.dismiss!(convIdOf(convId), opts) } : {}),
		handoffSubagent: async (fromRunId, toRunId, payload) => {
			// 协作通道没接：如实说「不可用」，不假装成功（这是工具契约里的必填成员）。
			if (!input.handoff) throw new Error("Handoff is unavailable: this host has no collaboration channel.");
			return input.handoff(fromRunId, toRunId, payload);
		},
	};
}

/** 账本的四个出口里 `settled` 就是工具侧的「有变化」，其余两个同名直译。 */
function wakeReasonOf(result: SettleWaitResult): SettleWakeReason {
	return result.reason === "settled" ? "changed" : result.reason;
}
