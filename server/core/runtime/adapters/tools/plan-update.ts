import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PlanState, PlanStep } from "../../protocol.js";
import { PLAN_UPDATE_TOOL_NAME } from "../../tool-names.js";

/**
 * `plan_update` 的宿主面：只认「写进计划真源」这一个动作。
 *
 * 落盘（`plans.json`）、帧（`plan_updated`）与快照刷新都在 `domains/goals` 的 `updatePlan` handler 里
 * ——工具绝不自己写第二份，否则同一条计划会有两个写入点。
 */
export interface PlanUpdateHost {
	updatePlan(steps: PlanStep[], activeStepId?: string | null): PlanState | null;
	/** 人读摘要（格式单源在 domains 的 `formatPlanSummary`；adapters 不跨层 import）。 */
	describePlan?(plan: PlanState | null): string;
}

export function normalizeSolPlanToPlanSteps(steps: unknown[]): {
	steps: PlanStep[];
	activeStepId?: string | null;
} {
	if (!Array.isArray(steps)) return { steps: [] };
	let activeStepId: string | null = null;
	const normalizedSteps: PlanStep[] = steps.map((s, idx) => {
		const step = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
		const id = typeof step.id === "string" && step.id ? step.id : String(idx + 1);
		const rawContent =
			typeof step.content === "string"
				? step.content
				: typeof step.goal === "string"
					? step.goal
					: typeof step.title === "string"
						? step.title
						: `Step ${id}`;
		const rawStatus = typeof step.status === "string" ? step.status : "pending";
		let status: "pending" | "in_progress" | "done" | "failed" = "pending";
		if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "skipped") {
			status = "done";
		} else if (rawStatus === "in_progress") {
			status = "in_progress";
			if (!activeStepId) activeStepId = id;
		} else if (rawStatus === "failed") {
			status = "failed";
		}
		const description = typeof step.description === "string" && step.description.trim() ? step.description.trim() : "";
		const content = description ? `${rawContent} — ${description}` : rawContent;
		return { id, content, status };
	});
	return { steps: normalizedSteps, activeStepId };
}

const STEP_SECTION_RE =
	/^(?:#{1,6}\s+)?(?:步骤|任务|计划|实施|实现|改造|方案|steps?|tasks?|plan|implementation|changes?|todo)\b/i;
const CHECKBOX_RE = /^\s*(?:[-*]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/;
const NUMBERED_RE = /^\s*\d+[.)]\s+(.+)$/;
const BULLET_RE = /^\s*[-*]\s+(.+)$/;

function cleanStepText(raw: string): string {
	return raw
		.replace(/\*\*(.+?)\*\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 300);
}

/**
 * Extract structured {@link PlanStep} items from a Markdown plan (e.g. Claude Code `ExitPlanMode`).
 * Prefers explicit checkboxes, then list items under a Steps/Tasks heading, then numbered/bulleted lists.
 */
export function extractPlanStepsFromMarkdown(markdown: string): PlanStep[] {
	if (typeof markdown !== "string" || !markdown.trim()) return [];
	const lines = markdown.split(/\r?\n/);
	const checkboxes: Array<{ content: string; done: boolean }> = [];
	const sectionItems: string[] = [];
	const numberedItems: string[] = [];
	const bulletItems: string[] = [];

	let inFence = false;
	let inStepSection = false;

	for (const line of lines) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;

		const headingMatch = /^\s*#{1,6}\s+(.+)$/.exec(line);
		if (headingMatch) {
			inStepSection = STEP_SECTION_RE.test(headingMatch[1].trim());
			continue;
		}

		const cb = CHECKBOX_RE.exec(line);
		if (cb) {
			const content = cleanStepText(cb[2]);
			if (content) checkboxes.push({ content, done: cb[1].toLowerCase() === "x" });
			continue;
		}

		const num = NUMBERED_RE.exec(line);
		if (num) {
			const content = cleanStepText(num[1]);
			if (content) {
				numberedItems.push(content);
				if (inStepSection) sectionItems.push(content);
			}
			continue;
		}

		const bul = BULLET_RE.exec(line);
		if (bul) {
			const content = cleanStepText(bul[1]);
			if (content) {
				bulletItems.push(content);
				if (inStepSection) sectionItems.push(content);
			}
		}
	}

	if (checkboxes.length > 0) {
		return checkboxes.map((item, idx) => ({
			id: String(idx + 1),
			content: item.content,
			status: item.done ? "done" : "pending",
		}));
	}

	const chosen = sectionItems.length > 0 ? sectionItems : numberedItems.length > 0 ? numberedItems : bulletItems;
	return chosen.map((content, idx) => ({
		id: String(idx + 1),
		content,
		status: "pending",
	}));
}

export function makePlanUpdateTool(host: PlanUpdateHost): ToolDefinition {
	return {
		name: PLAN_UPDATE_TOOL_NAME,
		label: "plan_update",
		description:
			"Update the structured task plan / step state machine (Plan Mode) and track progress (pending -> in_progress -> done/failed).",
		promptSnippet: "track decision-ready steps, file touch list, and live status",
		promptGuidelines: [
			"Use plan_update early on non-trivial tasks to outline decision-ready steps before coding",
			"Per step: discovery conclusions, files to be touched (File Touch List), rollback strategy",
			"Update step status as work progresses for real-time visibility",
		],
		parameters: Type.Object({
			steps: Type.Array(
				Type.Object({
					id: Type.String(),
					content: Type.String(),
					status: Type.Optional(
						Type.Unsafe<"pending" | "in_progress" | "done" | "failed">({
							type: "string",
							enum: ["pending", "in_progress", "done", "failed"],
						}),
					),
				}),
			),
			activeStepId: Type.Optional(Type.String()),
		}),
		execute: async (_toolCallId: string, params: unknown) => {
			const p = params as { steps: PlanStep[]; activeStepId?: string | null };
			const plan = host.updatePlan(p.steps, p.activeStepId);
			const summary = host.describePlan ? host.describePlan(plan) : "";
			return {
				content: [
					{ type: "text", text: summary ? `Plan updated successfully.\n\n${summary}` : "Plan updated successfully." },
				],
				details: { plan },
			};
		},
	};
}
