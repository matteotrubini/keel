// `background-task-notification` 的**归一单源**：服务端在任务状态变化时往转录落一条
// `customType: "background-task-notification"` 的 custom 消息（`display: true`），
// 正文是给人/模型看的文本，`details.job` 是同一时刻的**规范 job 行**（与工具回执同形）。
//
// 本模块只做一件事：**载荷形状 → 条目**。它有两层：
//   · 单形状归一原语（`parseBgTaskNotification` / `bgTaskFromJobRow` / `bgTaskFromSnapshot`）；
//   · 形状分派（`bgTaskEntriesFromDetails` / `bgTaskEntriesFromNotice`）—— **唯一**一处决定
//     「`details` 里哪一层是任务、正文要不要补字段」。聊天卡、底栏、面板都不许自己再判一次：
//     曾经聊天卡自己调单入口版本（只认插件快照 + XML 正文），keel 的 `details.job` 就漏成了原文。
//
// 全部纯函数、都不抛错 —— 认不出来就返回 `null` / 空数组，让原文照旧显示（别假装看懂了）。
import { BG_TASK_NOTIFICATION_TYPE } from "../../server/core/runtime/protocol-background.js";
import type { BgTaskEntry } from "./bg-task-entry";
import { normalizeBgTaskStatus } from "./bg-task-list";

/** 通知条目的固定 customType：服务端与前端必须同一个字，所以单源在协议层。 */
export { BG_TASK_NOTIFICATION_TYPE };

const OPEN_TAG = `<${BG_TASK_NOTIFICATION_TYPE}>`;

/** 正文里出现开标签才算通知；日志/普通文本不会命中。 */
export function isBgTaskNotificationText(text: string): boolean {
	return typeof text === "string" && text.includes(OPEN_TAG);
}

function unescapeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function tagValue(text: string, name: string): string {
	const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
	return m ? unescapeXml(m[1].trim()) : "";
}

function intValue(raw: string): number | undefined {
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

function strValue(raw: unknown): string {
	return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 解析通知正文：
 *
 * ```
 * <background-task-notification>
 *   <task-id>…</task-id>
 *   <task-name>…</task-name>
 *   <status>completed|failed|killed</status>
 *   <exit-code>0</exit-code>
 *   <error>…</error>
 *   <output-file>/abs/path.output</output-file>
 *   <summary>…</summary>
 *   <guidance>…</guidance>
 * </background-task-notification>
 * ```
 *
 * 没有任务 id 就没有可追踪的身份，返回 `null`（原文照旧显示，不做半截卡片）。
 */
export function parseBgTaskNotification(text: string): BgTaskEntry | null {
	if (!isBgTaskNotificationText(text)) return null;
	const id = tagValue(text, "task-id");
	if (!id) return null;
	const status = normalizeBgTaskStatus(tagValue(text, "status")) ?? "completed";
	const exitCode = intValue(tagValue(text, "exit-code"));
	const error = tagValue(text, "error");
	const summary = tagValue(text, "summary");
	const guidance = tagValue(text, "guidance");
	const name = tagValue(text, "task-name") || id;
	return {
		id,
		name,
		status,
		outputPath: tagValue(text, "output-file"),
		...(exitCode === undefined ? {} : { exitCode }),
		...(error ? { error } : {}),
		...(summary ? { summary } : {}),
		...(guidance ? { guidance } : {}),
	};
}

/**
 * 规范 job 行（`BgJobRow`，`kind:"job"`）→ 聊天/面板同一种条目形状。
 *
 * 这是 keel 自己那套工具（`bash` 后台、`bg_task`、`bg_servers` 帧）的归一入口：
 * 判别只看**形状**（`kind === "job"` 或带 `taskId`），不看工具名 —— 工具会改名，形状不会。
 * 认不出（没 `taskId`、也没有状态）返回 `null`，让原文照旧显示。
 */
export function bgTaskFromJobRow(raw: unknown): BgTaskEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const o = raw as Record<string, unknown>;
	const kind = strValue(o.kind);
	const taskId = strValue(o.taskId);
	// 身份优先用裸 id（`taskId` 是面板回传用的 token）；两者都没有就不算任务。
	const id = strValue(o.id) || taskId;
	if (!id) return null;
	if (kind && kind !== "job") return null;
	const status = normalizeBgTaskStatus(o.status) ?? "running";
	const command = strValue(o.command);
	const logPath = strValue(o.logPath);
	const name = strValue(o.name) || strValue(o.label) || command || id;
	const exitCode = typeof o.exitCode === "number" && Number.isFinite(o.exitCode) ? o.exitCode : undefined;
	const error = strValue(o.error);
	const since = typeof o.since === "number" && Number.isFinite(o.since) ? o.since : undefined;
	const endedAt = typeof o.endedAt === "number" && Number.isFinite(o.endedAt) ? o.endedAt : undefined;
	const pid = typeof o.pid === "number" && Number.isFinite(o.pid) && o.pid > 0 ? o.pid : undefined;
	return {
		id,
		...(taskId ? { taskId } : {}),
		name,
		status,
		outputPath: logPath,
		...(command ? { command } : {}),
		...(exitCode === undefined ? {} : { exitCode }),
		...(error ? { error } : {}),
		...(since === undefined ? {} : { startedAt: since }),
		...(endedAt === undefined ? {} : { endedAt }),
		...(pid === undefined ? {} : { pid }),
	};
}

/**
 * 把插件快照（`bg_run` / `bg_status` 的工具结果 `details.task`，或通知消息的 `details`）归一。
 * 结构上必须至少有 id + 认得出的 status + 输出路径/命令之一，否则当作「不是任务快照」。
 */
export function bgTaskFromSnapshot(raw: unknown): BgTaskEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const o = raw as Record<string, unknown>;
	const id = strValue(o.id);
	const status = normalizeBgTaskStatus(o.status);
	const outputPath = strValue(o.outputPath);
	const command = strValue(o.command);
	if (!id || !status || (!outputPath && !command)) return null;
	const name = strValue(o.name) || id;
	const exitCode = typeof o.exitCode === "number" && Number.isFinite(o.exitCode) ? o.exitCode : undefined;
	const error = strValue(o.error);
	const startedAt = typeof o.startTime === "number" && Number.isFinite(o.startTime) ? o.startTime : undefined;
	const endedAt = typeof o.endTime === "number" && Number.isFinite(o.endTime) ? o.endTime : undefined;
	return {
		id,
		name,
		status,
		outputPath,
		...(command ? { command } : {}),
		...(exitCode === undefined ? {} : { exitCode }),
		...(error ? { error } : {}),
		...(startedAt === undefined ? {} : { startedAt }),
		...(endedAt === undefined ? {} : { endedAt }),
	};
}

/**
 * `details` → 条目列表（**形状分派的唯一一处**）：先认规范 job 行（`job` / `jobs`），
 * 再认老插件快照（`task` / `tasks`）。顺序是有意的 —— 新转录里三种工具发的都是 job 行，
 * 老转录里才有 `task/tasks` 那一套。判别只看**形状**，不看工具名：工具会改名，形状不会。
 */
export function bgTaskEntriesFromDetails(details: unknown): BgTaskEntry[] {
	if (!details || typeof details !== "object" || Array.isArray(details)) return [];
	const o = details as Record<string, unknown>;
	const out: BgTaskEntry[] = [];
	const single = bgTaskFromJobRow(o.job);
	if (single) out.push(single);
	if (Array.isArray(o.jobs)) {
		for (const item of o.jobs) {
			const entry = bgTaskFromJobRow(item);
			if (entry) out.push(entry);
		}
	}
	const legacy = bgTaskFromSnapshot(o.task);
	if (legacy) out.push(legacy);
	if (Array.isArray(o.tasks)) {
		for (const item of o.tasks) {
			const entry = bgTaskFromSnapshot(item);
			if (entry) out.push(entry);
		}
	}
	return out;
}

/** 快照里没有 `summary`/`guidance`，通知正文里有：补上，但**不覆盖**快照的权威字段。 */
function mergeNotificationText(entry: BgTaskEntry, parsed: BgTaskEntry): BgTaskEntry {
	return {
		...entry,
		...(entry.summary || !parsed.summary ? {} : { summary: parsed.summary }),
		...(entry.guidance || !parsed.guidance ? {} : { guidance: parsed.guidance }),
		...(entry.error || !parsed.error ? {} : { error: parsed.error }),
	};
}

/**
 * 一条通知消息（正文 + `details`）→ 条目列表。
 *
 * 1. `details` 里认得出任务就用它（权威字段）：先认包装形状（`job`/`jobs`/`task`/`tasks`），
 *    再认「老插件把快照直接摊在 details 上」（没有那两层）；
 * 2. 正文只补 `summary`/`guidance`/`error` —— 而且要贴到正文所指的那条（`<task-id>`）上，
 *    不靠“取第一条”猜（`details.jobs` 可以是多条）；
 * 3. `details` 里什么形状都不像（老版本插件只发正文）才退回解正文。
 *
 * keel 自己的通知正文是 `[Background job …]`（不是 XML）→ 解析返回 `null`，第 1 步原样返回。
 */
export function bgTaskEntriesFromNotice(text: string, details: unknown): BgTaskEntry[] {
	const byShape = bgTaskEntriesFromDetails(details);
	const flat = byShape.length > 0 ? null : bgTaskFromSnapshot(details);
	const parsed = parseBgTaskNotification(text);
	const byDetails = byShape.length > 0 ? byShape : flat ? [flat] : [];
	if (!parsed) return byDetails;
	if (byDetails.length === 0) return [parsed];
	const at = byDetails.findIndex((entry) => entry.id === parsed.id);
	if (at < 0) return byDetails;
	return byDetails.map((entry, i) => (i === at ? mergeNotificationText(entry, parsed) : entry));
}
