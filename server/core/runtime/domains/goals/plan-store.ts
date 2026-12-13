import { readFileSync } from "node:fs";
import type { PlanState, PlanStep, PlanStepStatus } from "../../protocol.js";
import { createSerializedJsonWriter, type SerializedJsonWriter } from "../../serialized-json-writer.js";

const VALID_STATUSES = new Set<PlanStepStatus>(["pending", "in_progress", "done", "failed"]);
const CONTENT_MAX = 1000;

function readStepContent(step: unknown): string {
	const raw = (step && typeof step === "object" ? step : {}) as Record<string, unknown>;
	if (typeof raw.content === "string") return raw.content.slice(0, CONTENT_MAX);
	const title = typeof raw.title === "string" ? raw.title.trim() : "";
	const desc = typeof raw.description === "string" ? raw.description.trim() : "";
	const combined = title && desc ? `${title} — ${desc}` : title || desc;
	return combined.slice(0, CONTENT_MAX);
}

export interface PlanStoreOptions {
	/** `plans.json` 的落点（宿主 `stateStore.dataDir` 下）；缺省 = 只存内存。 */
	file?: string;
	now?(): number;
}

/**
 * 计划状态的唯一所有者（老树 `PlanManager` 的口径照搬，只换掉「会话绑定」的入口）：
 * 键是**会话 id**（`c-1` 这类对话 id 跨重启就没了，只做本进程的别名），
 * `plans.json` 是可重建的缓存投影，落盘走串行队列、不阻塞事件循环。
 */
export class PlanStore {
	private readonly writer: SerializedJsonWriter | undefined;
	private readonly now: () => number;
	private readonly bySession = new Map<string, PlanState>();
	private readonly byConversation = new Map<string, PlanState>();

	constructor(options: PlanStoreOptions = {}) {
		this.now = options.now ?? Date.now;
		this.writer = options.file ? createSerializedJsonWriter(options.file, { label: "plans.json" }) : undefined;
		if (options.file) this.load(options.file);
	}

	private load(file: string): void {
		let raw: Record<string, unknown>;
		try {
			raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		} catch {
			// 没有 / 读不动 / 不是 JSON：都当空缓存（投影可重建，不值得让进程起不来）。
			return;
		}
		for (const [key, value] of Object.entries(raw)) {
			if (!value || typeof value !== "object") continue;
			if (!Array.isArray((value as { steps?: unknown }).steps)) continue;
			this.bySession.set(key, value as PlanState);
		}
	}

	/**
	 * 写盘快照：只有「认得会话 id」的计划才落盘（对话 id 是进程内别名，写进去就是垃圾）。
	 * `write()` 排队即返回：这份文件是缓存，丢一次能从下一轮的帧重建。
	 */
	private save(): void {
		if (!this.writer) return;
		const snapshot: Record<string, PlanState> = {};
		for (const [key, plan] of this.bySession) snapshot[key] = { ...plan };
		this.writer.write(snapshot);
	}

	/** 等排队中的写入落定（测试 / 关停用）。 */
	async flush(): Promise<void> {
		await this.writer?.flush();
	}

	private remember(conversationId: string, sessionId: string | undefined, plan: PlanState): PlanState {
		this.byConversation.set(conversationId, plan);
		if (sessionId) {
			this.bySession.set(sessionId, plan);
			this.save();
		}
		return plan;
	}

	getPlan(conversationId: string, sessionId?: string): PlanState | null {
		const byConv = this.byConversation.get(conversationId);
		if (byConv) return byConv;
		const key = sessionId ?? conversationId;
		const plan = this.bySession.get(key);
		if (plan) this.byConversation.set(conversationId, plan);
		return plan ?? null;
	}

	/** 整份替换（面板 `plan_update` 与工具链共用）：归一化后 `activeStepId` 缺省取第一个在跑的步骤。 */
	setPlan(
		conversationId: string,
		steps: PlanStep[],
		activeStepId?: string | null,
		sessionId?: string,
		markdown?: string | null,
	): PlanState {
		const current = this.getPlan(conversationId, sessionId);
		const normalized: PlanStep[] = (Array.isArray(steps) ? steps : []).map((step, index) => {
			const status = VALID_STATUSES.has(step.status) ? step.status : "pending";
			return {
				id: String(step.id || `step-${index + 1}`),
				content: readStepContent(step),
				status,
			};
		});
		let effectiveActiveId = activeStepId;
		if (effectiveActiveId === undefined) {
			const running = normalized.find((step) => step.status === "in_progress");
			effectiveActiveId = running ? running.id : null;
		}
		const effectiveMarkdown =
			markdown === undefined
				? current?.markdown
				: typeof markdown === "string" && markdown.trim()
					? markdown.trim()
					: undefined;
		const plan: PlanState = {
			steps: normalized,
			activeStepId: effectiveActiveId,
			...(effectiveMarkdown ? { markdown: effectiveMarkdown } : {}),
			updatedAt: this.now(),
		};
		if (sessionId) {
			if (normalized.length === 0 && !effectiveMarkdown) this.bySession.delete(sessionId);
			else this.bySession.set(sessionId, plan);
		}
		this.byConversation.set(conversationId, plan);
		this.save();
		return plan;
	}

	setMarkdown(conversationId: string, markdown: string | null, sessionId?: string): PlanState {
		const current = this.getPlan(conversationId, sessionId);
		const steps = current?.steps ?? [];
		const activeStepId = current?.activeStepId ?? null;
		const trimmed = typeof markdown === "string" ? markdown.trim() : "";
		const plan: PlanState = {
			steps,
			activeStepId,
			...(trimmed ? { markdown: trimmed } : {}),
			updatedAt: this.now(),
		};
		if (sessionId) {
			if (steps.length === 0 && !trimmed) this.bySession.delete(sessionId);
			else this.bySession.set(sessionId, plan);
		}
		this.byConversation.set(conversationId, plan);
		this.save();
		return plan;
	}

	updateStep(conversationId: string, stepId: string, patch: Partial<PlanStep>, sessionId?: string): PlanState | null {
		const current = this.getPlan(conversationId, sessionId);
		if (!current) return null;
		const index = current.steps.findIndex((step) => step.id === stepId);
		if (index === -1) return null;
		const before = current.steps[index];
		const status = patch.status && VALID_STATUSES.has(patch.status) ? patch.status : before.status;
		const { id: _ignored, ...rest } = patch;
		const next: PlanStep = {
			...before,
			...rest,
			status,
			content: String(rest.content ?? before.content ?? "").slice(0, CONTENT_MAX),
		};
		const steps = [...current.steps];
		steps[index] = next;
		// 状态换了就跟一次焦点：在跑 = 接棒；离开焦点 = 往后找第一个还没完成的。
		let activeStepId = current.activeStepId;
		if (patch.status === "in_progress") activeStepId = stepId;
		else if (current.activeStepId === stepId && patch.status) {
			activeStepId = steps.find((step) => step.status === "pending" || step.status === "in_progress")?.id ?? null;
		}
		return this.remember(conversationId, sessionId, {
			steps,
			activeStepId,
			...(current.markdown ? { markdown: current.markdown } : {}),
			updatedAt: this.now(),
		});
	}

	deleteStep(conversationId: string, stepId: string, sessionId?: string): PlanState | null {
		const current = this.getPlan(conversationId, sessionId);
		if (!current) return null;
		if (!current.steps.some((step) => step.id === stepId)) return current;
		const steps = current.steps.filter((step) => step.id !== stepId);
		const activeStepId =
			current.activeStepId === stepId
				? (steps.find((step) => step.status === "pending" || step.status === "in_progress")?.id ?? null)
				: current.activeStepId;
		return this.remember(conversationId, sessionId, {
			steps,
			activeStepId,
			...(current.markdown ? { markdown: current.markdown } : {}),
			updatedAt: this.now(),
		});
	}

	addStep(conversationId: string, step: PlanStep, afterStepId?: string, sessionId?: string): PlanState | null {
		const current = this.getPlan(conversationId, sessionId);
		const existing = current?.steps ?? [];
		const status = step.status && VALID_STATUSES.has(step.status) ? step.status : "pending";
		const added: PlanStep = {
			id: String(step.id || `step-${this.now()}`),
			content: readStepContent(step),
			status,
		};
		const at = afterStepId ? existing.findIndex((item) => item.id === afterStepId) : -1;
		const steps = at === -1 ? [...existing, added] : [...existing.slice(0, at + 1), added, ...existing.slice(at + 1)];
		const activeStepId = current?.activeStepId ?? (added.status === "in_progress" ? added.id : null);
		return this.remember(conversationId, sessionId, {
			steps,
			activeStepId,
			...(current?.markdown ? { markdown: current.markdown } : {}),
			updatedAt: this.now(),
		});
	}

	/** 工具上下文里的那份人读摘要（老树 `describePlan` 逐字同形）：格式单源在 `formatPlanSummary`。 */
	describePlan(conversationId: string, sessionId?: string): string {
		return formatPlanSummary(this.getPlan(conversationId, sessionId));
	}
}

/** 计划的唯一人读格式（工具回执、上下文摘要共用；`null`/空计划一律 "No active plan."）。 */
export function formatPlanSummary(plan: PlanState | null): string {
	if (!plan || (plan.steps.length === 0 && !plan.markdown)) return "No active plan.";
	if (plan.steps.length === 0 && plan.markdown) return plan.markdown;
	const done = plan.steps.filter((step) => step.status === "done").length;
	const lines = [`Plan Progress: ${done}/${plan.steps.length} completed`];
	plan.steps.forEach((step, index) => {
		const icon =
			step.status === "done" ? "[x]" : step.status === "in_progress" ? "[>]" : step.status === "failed" ? "[!]" : "[ ]";
		const current = step.id === plan.activeStepId ? " (current)" : "";
		lines.push(`${icon} ${index + 1}. ${step.content}${current}`);
	});
	return lines.join("\n");
}
