import { pick, type ServerLang } from "./i18n.js";
import { findDanglingToolCalls } from "./dangling-tools.js";

/** Metadata-only activity facts derived from a transcript (#1199 activity surface). */
export interface SubagentActivity {
	lastActivityAt?: number;
	currentTool?: string;
}

/** `new Date(ts).toISOString()` throws RangeError above this bound (8.64e15 ms). */
const MAX_ACTIVITY_TIMESTAMP_MS = 8_640_000_000_000_000;
/**
 * `currentTool` is rendered into a model-facing reply (and persisted in tool
 * `details`). On the ACP native-child path the block name can fall back to an
 * engine-supplied title (see `extractAcpToolName`), i.e. non-name text, so the
 * value is flattened to one bounded line before it leaves this leaf.
 */
const MAX_CURRENT_TOOL_LENGTH = 80;

function isUsableTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_ACTIVITY_TIMESTAMP_MS;
}

function sanitizeCurrentTool(name: string): string {
	return name.replace(/\s+/g, " ").trim().slice(0, MAX_CURRENT_TOOL_LENGTH);
}

/**
 * Derive last-activity metadata from transcript messages without reading tool
 * arguments or outputs: the last message timestamp by position (scanning from
 * the tail), plus the last unmatched toolCall. Unmatched-call matching is NOT
 * re-implemented here — `findDanglingToolCalls` is the single source, so the
 * `stopReason === "error" | "aborted"` exclusion is shared with transcript
 * repair. Accepts both the pi SDK message shape and the universal UiMessage
 * shape (same role/content/toolCallId fields), wrapped or unwrapped.
 *
 * `activityFloorAt` lets a producer raise the reported timestamp without a
 * second derivation at the call site. The two producers intentionally differ:
 * - universal/ACP passes `conv.updatedAt` as the floor, because that
 *   conversation is touched on every sink event and can be fresher than the
 *   last message timestamp;
 * - pi passes no floor: its registry carries no `updatedAt` (only
 *   `startedAt`/`settledAt`), so the pi value is the last message timestamp
 *   only. During a long stream or a long tool call no new message exists yet,
 *   so the pi number can read as idle for a healthy run — it is an activity
 *   timestamp, never a stall verdict (#1199 scope guard).
 */
export function deriveSubagentActivity(messages: readonly unknown[], activityFloorAt?: number): SubagentActivity {
	let lastActivityAt: number | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const entry = messages[i];
		if (typeof entry !== "object" || entry === null) continue;
		const wrapped = (entry as { message?: unknown }).message;
		const record = (typeof wrapped === "object" && wrapped !== null && "role" in wrapped ? wrapped : entry) as Record<
			string,
			unknown
		>;
		if (isUsableTimestamp(record.timestamp)) {
			lastActivityAt = record.timestamp;
			break;
		}
	}
	if (isUsableTimestamp(activityFloorAt)) {
		lastActivityAt = Math.max(lastActivityAt ?? 0, activityFloorAt);
	}

	const dangling = findDanglingToolCalls(messages.slice());
	const lastDangling = dangling[dangling.length - 1];
	const currentTool = lastDangling ? sanitizeCurrentTool(lastDangling.toolName) : "";

	return {
		...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
		...(currentTool ? { currentTool } : {}),
	};
}

/**
 * Render the `#1199` running-branch activity lines (metadata only, no stall
 * verdict). Returns "" when the snapshot carries no activity metadata, so
 * snapshots without the fields render exactly as before.
 */
export function formatSubagentRunningActivity(
	activity: SubagentActivity = {},
	lang: ServerLang,
	nowMs: number = Date.now(),
): string {
	const snapshot = activity ?? {};
	const parts: string[] = [];
	if (isUsableTimestamp(snapshot.lastActivityAt)) {
		const lastActivityIso = new Date(snapshot.lastActivityAt).toISOString();
		const idleSecs = Math.max(0, Math.floor((nowMs - snapshot.lastActivityAt) / 1000));
		parts.push(
			pick(
				lang,
				`\n最近活动：${lastActivityIso}（${idleSecs} 秒前）`,
				`\nLast activity: ${lastActivityIso} (${idleSecs}s ago)`,
				"subagents.get.running.activity",
				{ lastActivityIso, idleSecs },
			),
		);
	}
	const currentTool = snapshot.currentTool ? sanitizeCurrentTool(snapshot.currentTool) : "";
	if (currentTool) {
		parts.push(
			pick(lang, `\n当前工具：${currentTool}`, `\nCurrent tool: ${currentTool}`, "subagents.get.running.currentTool", {
				currentTool,
			}),
		);
	}
	return parts.join("");
}
