/**
 * 子代理终态收口（单源）：注册表（幂等）→ 账本（首个终态胜出）→ 完成通知（一 run 一条）。
 * 引擎只报事实（state / output / error / evidence），不再各自拼通知、各自写账本：以前 `complete`
 * 会绕过 `notifyOnDone`，轮次结束时还会再发一条（issue #1120 的「同一子代理两条通知」）。
 * 边界：本模块不管「何时算终态」（由回合 / complete / stop 触发），也不管投递策略（`subagent-notices.ts`）。
 */
import type { ClientRuntime } from "./client-runtime.js";
import type { SubagentRegistry, SubagentSettleState } from "../domains/subagents/registry.js";
import { shouldAutoNotify, type SubagentNoticeItem } from "../subagent-notices.js";
import {
	toLedgerEvidence,
	type LedgerRunRecord,
	type SubagentLedger,
	type TerminalLedgerState,
} from "../subagent-ledger.js";
import type { SubagentEvidence } from "../subagent-evidence.js";

export interface SubagentSettlementOutcome {
	state: SubagentSettleState;
	error?: string;
	output?: string;
	evidence?: SubagentEvidence;
	/** 注册表里没有这条 run 时的兜底身份（跨客户端过户 / 旧 run）。 */
	parentId?: string;
	type?: string;
	title?: string;
	cwd?: string;
}

export interface SubagentSettlementDeps {
	registry: SubagentRegistry;
	/** 账本按「父对话的持有者」取：过户 / 跨客户端时是别人的 dataDir。 */
	ledgerFor(owner: ClientRuntime): SubagentLedger | undefined;
	/** 通知口：登记归属后交给 `subagent-notices.ts`（一 run 一条的闸门在那边）。 */
	announce(owner: ClientRuntime, parentId: string, item: SubagentNoticeItem): void;
	now(): number;
}

export interface SubagentSettlement {
	/**
	 * `notify:false` 只给父对话已经在同步回包里知道结果的路径（派发即失败）；stop 永不通告。
	 * 同一个 run 重复收口是安全的：注册表幂等、账本首个终态胜出、通知按 run id 去重。
	 */
	settle(owner: ClientRuntime, runId: string, outcome: SubagentSettlementOutcome, opts?: { notify?: boolean }): void;
}

export function createSubagentSettlement(deps: SubagentSettlementDeps): SubagentSettlement {
	return {
		settle(owner, runId, outcome, opts = {}): void {
			const record = deps.registry.get(runId);
			// 落盘判据的取料点：**对话自己**（不是 `sessionFile` 有没有值）。
			const settledConv = owner.registry.get(runId);
			deps.registry.settle(
				runId,
				outcome.error === undefined ? { state: outcome.state } : { state: outcome.state, error: outcome.error },
			);

			// 账本终态跟注册表的**首个**终态走：重复收口 / stop 后迟到的 complete 都不会把它翻回去。
			const settled = deps.registry.get(runId);
			const terminal = settled?.state ?? outcome.state;
			const finishedAt = deps.now();
			const ledgerState: TerminalLedgerState =
				terminal === "done" ? "done" : terminal === "failed" ? "failed" : "canceled";
			const ledger = deps.ledgerFor(owner);
			if (ledger) {
				const patch: Partial<LedgerRunRecord> = {
					...(outcome.output ? { outputTail: outcome.output } : {}),
					...(outcome.error ? { error: outcome.error } : {}),
					...(outcome.evidence ? { evidence: toLedgerEvidence(outcome.evidence) } : {}),
					// 转录路径与「会不会落盘」同一源（对话的存储事实），别看 `sessionFile` 有没有值：
					// 会话一开就有值，把两者混用会让账本把一次性运行也标成持久化。
					...(settledConv?.meta.sessionFile ? { sessionFile: settledConv.meta.sessionFile } : {}),
					persisted: settledConv ? !settledConv.ephemeral : false,
				};
				// 首个终态就是定论：complete 之后迟到的失败不会把 done 覆盖回去（#981 / #964）。
				if (!ledger.finish(runId, ledgerState, patch) && !ledger.read(runId)) {
					ledger.upsert({
						...patch,
						runId,
						parentRunId: record?.parentId ?? outcome.parentId ?? "",
						cwd: outcome.cwd ?? owner.cwd,
						type: record?.type ?? outcome.type ?? "subagent",
						title: record?.title ?? outcome.title ?? runId,
						// `prompt` 只放派发时的原始任务：续跑读它，摘要只进 `outputTail`（以前写成摘要会重派错任务）。
						prompt: record?.prompt ?? outcome.title ?? runId,
						persisted: settledConv ? !settledConv.ephemeral : false,
						createdAt: finishedAt,
						state: ledgerState,
						finishedAt,
						updatedAt: finishedAt,
						bootId: "",
					});
				}
			}

			// 只有「这次调用就是那个胜出的终态」才通告：stop 打到已完成的 run、迟到的失败都不再发。
			if (opts.notify === false || outcome.state !== terminal || terminal === "stopped") return;
			if (!shouldAutoNotify(settled?.notifyOnDone)) return;
			const parentId = settled?.parentId ?? outcome.parentId;
			if (!parentId) return;
			deps.announce(owner, parentId, {
				id: runId,
				type: settled?.type ?? outcome.type ?? "subagent",
				title: settled?.title ?? outcome.title ?? runId,
				state: settled?.state === "failed" ? "failed" : "done",
				output: outcome.output ?? "",
				...(outcome.error ? { error: outcome.error } : {}),
			});
		},
	};
}
