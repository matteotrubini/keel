import { readFileSync } from "node:fs";
import { deriveNativeCliTitleFromInput } from "./core/runtime/domains/native-cli/title.js";
import { isDefaultNativeCliTitle } from "./native-cli.js";
import { stripAnsi } from "./terminals.js";

/**
 * 从 CLI 终端回卷缓冲或原生会话转录里回填会话名（**纯函数，单源**）。
 *
 * 老实现这段逻辑内联在 `AgentService#tryExtractNativeCliTitleFromTerminal` 上，core 的 CLI 宿主
 * （`server/native-cli-host.ts`）要的是同一件事，所以整段抽到这里：两边只调这一个函数，
 * 判定规则（自底向上找最后一行「有意义」的输出）里里外外只有一份。
 *
 * 三条语意与老实现逐字一致：
 * 1. **用户改过名就不再动**（`isDefaultNativeCliTitle` 闸）：函数返回 `undefined`；
 * 2. 只看最后一行有内容的输出，纯框线 / 分隔线跳过（含圆角框线 `╭╮╰╯` 与剥除提示符后仍为框线的行）；
 * 3. 去掉行首提示符（`>` / `$` / `📎` / `╭─` …），超 30 字截断加 `…`；派生结果仍是自动名就放弃。
 */
const DECORATION = /^[\u2500-\u259f\u2013-\u2015·•\s_-]+$/;
const PROMPT_MARKS = /^([>▶$➜📎]|╭─|╰─)\s*/u;
const LEADING_MARKS = /^([>▶$➜%?#📎]|╭─|╰─)\s*/u;
const TUI_CHROME =
	/^(?:for shortcuts|Auto mode:|Thinking\b|Working\b|Loading\b|Press ctrl\+o\b|Pi can explain\b|Update Available\b|New version \S+ is available\b|Changelog:|If this looks like a pi bug\b|Model:|escape interrupt\b|\[(?:Context|Skills|Extensions|Themes|Prompts)\]$|[↑↓]\d|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[KMG]\b)/i;
const MAX_TITLE = 30;

export interface NativeCliTitleHint {
	/** 当前标题：仍是自动名才允许回填（用户改过名 = 永不覆盖）。 */
	title: string;
	preset?: string;
	executable?: string;
}

function acceptTitle(clean: string, hint: NativeCliTitleHint): string | undefined {
	if (
		clean.length < 2 ||
		DECORATION.test(clean) ||
		clean.startsWith("Error:") ||
		clean.startsWith("warning") ||
		TUI_CHROME.test(clean)
	)
		return undefined;
	const title = clean.length > MAX_TITLE ? `${clean.slice(0, MAX_TITLE)}…` : clean;
	return isDefaultNativeCliTitle(title, hint.preset, hint.executable) ? undefined : title;
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) return text;
		}
	}
	return "";
}

/** 从 Pi 原生 `session.jsonl` 的首条用户消息派生会话名（比终端 TUI 抓屏更精确）。 */
export function nativeCliTitleFromSessionFile(sessionFile: string, hint: NativeCliTitleHint): string | undefined {
	if (!sessionFile) return undefined;
	if (!isDefaultNativeCliTitle(hint.title, hint.preset, hint.executable)) return undefined;
	let raw: string;
	try {
		raw = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const entry = JSON.parse(trimmed) as { type?: unknown; message?: { role?: unknown; content?: unknown } };
			if (entry.type !== "message" || entry.message?.role !== "user") continue;
			const text = extractUserText(entry.message.content);
			const title = deriveNativeCliTitleFromInput(text, hint.preset, hint.executable);
			if (title) return title;
		} catch {
			// Ignore partial/malformed trailing lines while the CLI is appending.
		}
	}
	return undefined;
}

export function nativeCliTitleFromTerminalOutput(output: string, hint: NativeCliTitleHint): string | undefined {
	if (!output) return undefined;
	if (!isDefaultNativeCliTitle(hint.title, hint.preset, hint.executable)) return undefined;
	const normalized = output.replace(/\x1b\[\d*(?:;\d*)?[Hf]/g, "\n");
	const lines = stripAnsi(normalized).split("\n");
	// 先找带提示符（> / ▶ / $ ...）的用户输入行，避免全屏 TUI 底部的状态栏/spinner 残片（如 "ng"）抢标题。
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trim();
		if (!line || DECORATION.test(line) || !PROMPT_MARKS.test(line)) continue;
		const title = acceptTitle(line.replace(PROMPT_MARKS, "").trim(), hint);
		if (title) return title;
	}
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trim();
		if (!line || line.length < 2 || DECORATION.test(line)) continue;
		const title = acceptTitle(line.replace(LEADING_MARKS, "").trim(), hint);
		if (title) return title;
	}
	return undefined;
}
