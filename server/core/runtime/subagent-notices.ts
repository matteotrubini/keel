/**
 * 子代理完成通知（单源）：渲染 + 合并窗口 + 限速顺延 + 提交点。pi 引擎（`app/subagent-runtime.ts`）
 * 与通用引擎（`server/universal/universal-session.ts`）共用这一份，各自只提供口：投递（`deliver`）、
 * 提交（`markNotified` / `markNotifyFailed`）、幂等读（`isNoticeSettled`）、告警（`warn`）。
 * 1. **一 run 一条**：`ids` 覆盖「欠着 + 在途」，提交点才释放；`isNoticeSettled` 兜住历史已结清。
 * 2. **限速只随投递前进**：`dispatchedAt` / `dispatched` 只在真的投出去时写；顺延路径零写入。
 * 3. **顺延有界**：`holdUntil` 是绝对截止（上次投递 + 窗口），到点无条件投；绝不 `return` 丢掉。
 * 4. **提交点在后**：先记账（引擎在终态跃迁时写）→ 真送进去才 `markNotified`；失败 `markNotifyFailed` + warning。
 * 本模块**不写生命周期**：完成事实由引擎在终态跃迁处落账本，这里只负责「怎么送出去」。
 */

export interface SubagentNoticeItem {
	id: string;
	type: string;
	title: string;
	state: "done" | "failed";
	output: string;
	error?: string;
}

export interface SubagentNoticeOptions {
	now(): number;
	/** 投递口：`noteConversation(parentId, text)`；抛错 = 没送进去（不写 notifiedAt）。 */
	deliver(parentId: string, text: string): Promise<void>;
	/** 账本提交点：真的送进去那一刻。 */
	markNotified(runId: string): void;
	/** 账本留痕：没送进去的原因与次数。 */
	markNotifyFailed(runId: string, reason: string): void;
	/**
	 * 这笔义务是否已经结清（已通知，或已按终态失败留痕）。持久半边：重启后同一 run 不得再通告。
	 * 引擎把它接到自己的账本 / 会话字段上。
	 */
	isNoticeSettled(runId: string): boolean;
	/** 投递失败时给用户的可见提示。 */
	warn(text: string, textEn: string): void;
	/** 合并窗口（毫秒）：这段时间内到达的完成通知合并成一条。 */
	batchDelayMs?: number;
	/** 熔断窗口与上限：窗口内超过上限的那批顺延到窗口末再投。 */
	burstWindowMs?: number;
	burstMax?: number;
}

export interface SubagentNotices {
	/** 记一笔完成通知（同一父对话的会合并；同一 run 只记一次）。`isDisposed` 在入队那一刻固定。 */
	announce(input: { parentId: string; isDisposed: () => boolean; item: SubagentNoticeItem }): void;
	/** 尚未结清的义务数（诊断 / 测试用）：欠着的与在途的都算。 */
	pending(): number;
}

interface Outbox {
	isDisposed: () => boolean;
	/** 欠着、还没投的条目。 */
	owed: SubagentNoticeItem[];
	/** 欠着 + 在途的 run id：唯一一笔义务的身份，提交点才释放。 */
	ids: Set<string>;
	timer?: ReturnType<typeof setTimeout>;
	/** 顺延截止（绝对时间）：只在「窗口内超限」时写，投递后清除。 */
	holdUntil?: number;
	/** 上一次**投递成功**的时间与当前窗口内已投批次数：只在投递时前进。 */
	dispatchedAt?: number;
	dispatched: number;
}

const DEFAULT_BATCH_DELAY_MS = 400;
const DEFAULT_BURST_WINDOW_MS = 60_000;
const DEFAULT_BURST_MAX = 2;

/** 通知正文（转录里能 `grep` 到的稳定标题；历史上有 32 条同款）。 */
export const SUBAGENT_NOTICE_HEADER = "[子代理执行完成通知]";

/**
 * 历史英文标题：旧版在英文环境渲染过，旧转录里还在。**只用于识别，不再渲染**——
 * 前端判“这条是不是完成通知”时两份标题都由本模块提供，别在组件里手写。
 */
export const LEGACY_SUBAGENT_NOTICE_HEADER_EN = "[Subagent Execution Completion Notice]";

/**
 * 自动通知的唯一判据（两个引擎共用）：只有显式 `false` 与 `"manual"` 关掉通知，其余（含未传）都通知。
 * `"manual"` 仍只有 pi 引擎支持（通用引擎在派发处就拒掉），判据本身与引擎无关。
 */
export function shouldAutoNotify(notifyOnDone?: boolean | "manual"): boolean {
	return notifyOnDone !== false && notifyOnDone !== "manual";
}

export function renderSubagentNotice(items: readonly SubagentNoticeItem[]): string {
	const lines: string[] = [`${SUBAGENT_NOTICE_HEADER} 共有 ${items.length} 个子代理已完成：`, ""];
	for (const item of items) {
		const badge = item.state === "done" ? "✅ 正常完成" : `❌ 执行失败${item.error ? `（${item.error}）` : ""}`;
		lines.push(`- **${item.id}**（${item.type} · ${item.title}）— ${badge}`);
		const summary = item.output.trim().slice(-500);
		if (summary) {
			lines.push(`  - 产出摘要:`);
			lines.push(`  > ${summary.replace(/\r?\n/g, "\n  > ")}`);
		}
	}
	return lines.join("\n");
}

export function createSubagentNotices(options: SubagentNoticeOptions): SubagentNotices {
	const batchDelayMs = options.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
	const burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
	// 下限锁 1：0 会让「超限」永远成立，顺延又变成永远出不了窗口的同一类 bug。
	const burstMax = Math.max(1, options.burstMax ?? DEFAULT_BURST_MAX);
	const outboxes = new Map<string, Outbox>();

	const schedule = (parentId: string, box: Outbox, at: number): void => {
		if (box.timer) clearTimeout(box.timer);
		box.timer = setTimeout(
			() => {
				box.timer = undefined;
				flush(parentId, box);
			},
			Math.max(0, at - options.now()),
		);
		box.timer.unref?.();
	};

	/** 同一父对话的定时器只认这一个 outbox；陈旧定时器靠 `outboxes.get` 认领。 */
	const flush = (parentId: string, box: Outbox): void => {
		if (outboxes.get(parentId) !== box || box.owed.length === 0) return;
		if (box.isDisposed()) {
			// 父对话已释放：这批不再尝试，但义务**不结清**（账本里不会出现 notifiedAt）——别把「没送」写成「送过了」。
			box.owed.length = 0;
			box.ids.clear();
			outboxes.delete(parentId);
			return;
		}
		const at = options.now();
		if (box.holdUntil !== undefined && at < box.holdUntil) {
			schedule(parentId, box, box.holdUntil);
			return;
		}
		const inWindow = box.dispatchedAt !== undefined && at - box.dispatchedAt < burstWindowMs;
		if (inWindow && box.dispatched >= burstMax) {
			// 熔断顺延：截止时间取「上次投递 + 窗口」，是绝对时间。这里**不改限速状态**，
			// 所以重复 flush 是幂等的——这正是「顺延永远出不了窗口」的根因修法（issue #1120）。
			box.holdUntil = box.dispatchedAt! + burstWindowMs;
			schedule(parentId, box, box.holdUntil);
			return;
		}

		const batch = box.owed.splice(0);
		box.dispatched = inWindow ? box.dispatched + 1 : 1;
		box.dispatchedAt = at;
		box.holdUntil = undefined;
		const text = renderSubagentNotice(batch);
		// `notifiedAt` 只在真的送进去之后写：先记账再投递正是「账本说有、转录里没有」的根。
		void (async () => {
			try {
				await options.deliver(parentId, text);
				for (const item of batch) options.markNotified(item.id);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				for (const item of batch) options.markNotifyFailed(item.id, reason);
				options.warn(
					`子代理完成通知未能投递（${batch.length} 个）：${reason}`,
					`Subagent completion notice could not be delivered (${batch.length}): ${reason}`,
				);
			} finally {
				// 义务在提交点（成功或失败留痕）才结清：投递等一整轮父对话，在途期间不许再记第二笔。
				for (const item of batch) box.ids.delete(item.id);
				if (box.owed.length > 0) schedule(parentId, box, options.now() + batchDelayMs);
				// 空闲的 outbox 就是该父对话的限速状态：窗口内留着，过期就清（按父对话计，不按通知条数计）。
				else if (
					box.ids.size === 0 &&
					box.dispatchedAt !== undefined &&
					options.now() - box.dispatchedAt >= burstWindowMs &&
					outboxes.get(parentId) === box
				)
					outboxes.delete(parentId);
			}
		})().catch(() => {
			// 投递、记账、告警都是 best-effort 收尾；定时器里的这个 async 块再抛就是 unhandled rejection
			// （#1180 回归：告警自己的 `transport` 没了→整个进程被一条提示拖死）。
			// 义务已在 `finally` 里结清，吞掉不会留下「永远欠着」的 outbox。
		});
	};

	return {
		announce({ parentId, isDisposed, item }): void {
			if (!item.id || options.isNoticeSettled(item.id)) return;
			let box = outboxes.get(parentId);
			if (!box) {
				box = { isDisposed, owed: [], ids: new Set(), dispatched: 0 };
				outboxes.set(parentId, box);
			}
			box.isDisposed = isDisposed;
			if (box.ids.has(item.id)) return;
			box.ids.add(item.id);
			box.owed.push(item);
			// 顺延期间有新完成：目标仍是同一个绝对截止，新条目只能合并进来，不能把窗口往后推。
			schedule(parentId, box, Math.max(options.now() + batchDelayMs, box.holdUntil ?? 0));
		},
		pending: () => [...outboxes.values()].filter((box) => box.owed.length > 0 || box.ids.size > 0).length,
	};
}
