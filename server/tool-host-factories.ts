import { readFileSync, statSync } from "node:fs";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { normalizePathKey } from "./client-state.js";
import type { ScheduleToolHost } from "./schedule-agent-tool.js";
import type { SchedulerStore } from "./scheduler-tasks.js";
import type { ConversationReadHost } from "./conversation-read-tool.js";
import type { ClaimFilesHost } from "./claim-files-tool.js";
import type { ClaimStore } from "./claim-store.js";
import type { SkillToolHost } from "./skill-tool.js";
import { MAX_TRANSCRIPT_SCAN_BYTES, piSessionsRoot } from "./session-search.js";
import { projectSessionText } from "./session-projection.js";

export interface ConversationReadLike {
	id: string;
	title: string;
	cwd: string;
	isSubagent?: boolean;
	parentId?: string;
	session: {
		getSessionStats(): { totalMessages: number };
		isStreaming: boolean;
	};
}

export function createScheduleToolHost(ctx: {
	getSchedulerStore: () => SchedulerStore | undefined;
	getCwd: () => string;
	getActiveId: () => string;
	getConversation: (id: string) => { cwd?: string; session: { sessionFile?: string | null } } | undefined;
}): ScheduleToolHost {
	return {
		store: () => ctx.getSchedulerStore(),
		cwd: () => ctx.getCwd(),
		activeConversationId: () => ctx.getActiveId(),
		conversationInfo: (id?: string) => {
			try {
				const activeId = ctx.getActiveId();
				const target = (id ?? "").trim() ? ctx.getConversation((id ?? "").trim()) : ctx.getConversation(activeId);
				if (!target) return undefined;
				let sessionFile = "";
				try {
					sessionFile = String(target.session.sessionFile ?? "");
				} catch {
					sessionFile = "";
				}
				return { cwd: target.cwd ?? ctx.getCwd(), sessionFile };
			} catch {
				return undefined;
			}
		},
	};
}

export function createConversationReadHost<T extends ConversationReadLike = ConversationReadLike>(ctx: {
	getConversations: () => Iterable<T>;
	getConversation: (id: string) => T | undefined;
	getConvTranscript: (
		conv: T,
	) => Parameters<ConversationReadHost["readRunningConversation"]>[0] extends undefined ? never : any;
	getCwd: () => string;
}): ConversationReadHost {
	return {
		listRunningConversations: () => {
			const out: {
				id: string;
				title: string;
				cwd: string;
				messageCount: number;
				isStreaming: boolean;
				isSubagent: boolean;
				parentId?: string;
			}[] = [];
			for (const c of ctx.getConversations()) {
				let messageCount = 0;
				let isStreaming = false;
				try {
					messageCount = c.session.getSessionStats().totalMessages;
					isStreaming = c.session.isStreaming;
				} catch {}
				out.push({
					id: c.id,
					title: c.title,
					cwd: c.cwd,
					messageCount,
					isStreaming,
					isSubagent: !!c.isSubagent,
					...(c.parentId ? { parentId: c.parentId } : {}),
				});
			}
			return out;
		},
		readRunningConversation: (id) => {
			const c = ctx.getConversation(id);
			if (!c) return undefined;
			return { title: c.title, cwd: c.cwd, isSubagent: !!c.isSubagent, messages: ctx.getConvTranscript(c) };
		},
		listHistorySessions: async (scope, cwd) => {
			let infos: SessionInfo[];
			const targetCwd = cwd || ctx.getCwd();
			const extra = piSessionsRoot();
			if (scope === "all") {
				const defaultAll = await SessionManager.listAll().catch(() => []);
				const extraAll = extra ? await SessionManager.listAll(extra).catch(() => []) : [];
				const seen = new Set<string>();
				infos = [];
				for (const s of [...defaultAll, ...extraAll]) {
					const key = normalizePathKey(s.path);
					if (!seen.has(key)) {
						seen.add(key);
						infos.push(s);
					}
				}
				infos.sort((a, b) => b.modified.getTime() - a.modified.getTime());
			} else {
				const projectInfos = await SessionManager.list(targetCwd).catch(() => []);
				const extraInfos = extra ? await SessionManager.list(targetCwd, extra).catch(() => []) : [];
				const seen = new Set<string>();
				infos = [];
				for (const s of [...projectInfos, ...extraInfos]) {
					const key = normalizePathKey(s.path);
					if (!seen.has(key)) {
						seen.add(key);
						infos.push(s);
					}
				}
				infos.sort((a, b) => b.modified.getTime() - a.modified.getTime());
			}
			return infos.map((s) => ({
				path: s.path,
				name: s.name,
				firstMessage: s.firstMessage,
				messageCount: s.messageCount,
				modified: s.modified.getTime(),
				cwd: s.cwd,
			}));
		},
		readHistorySession: async (path) => {
			const extra = piSessionsRoot();
			const defaultAll = await SessionManager.listAll().catch(() => []);
			const extraAll = extra ? await SessionManager.listAll(extra).catch(() => []) : [];
			const seen = new Set<string>();
			const all: SessionInfo[] = [];
			for (const s of [...defaultAll, ...extraAll]) {
				const key = normalizePathKey(s.path);
				if (!seen.has(key)) {
					seen.add(key);
					all.push(s);
				}
			}
			const targetKey = normalizePathKey(path);
			const hit = all.find((s) => normalizePathKey(s.path) === targetKey);
			if (!hit) return undefined;
			try {
				if (statSync(hit.path).size > MAX_TRANSCRIPT_SCAN_BYTES) return undefined;
				const text = readFileSync(hit.path, "utf8");
				return {
					title: hit.name || hit.firstMessage,
					cwd: hit.cwd,
					sessionPath: hit.path,
					messages: projectSessionText(text).messages,
				};
			} catch {
				return undefined;
			}
		},
	};
}

export function createClaimToolHost(ctx: {
	resolveTarget: (ownerId?: string) => { id: string; title: string; cwd: string } | undefined;
	getActiveId: () => string;
	getCwd: () => string;
	getClaimStore: () => ClaimStore | undefined;
	ownerId?: string;
}): ClaimFilesHost {
	const target = () => ctx.resolveTarget(ctx.ownerId);
	return {
		cwd: () => target()?.cwd ?? ctx.getCwd(),
		self: () => {
			const t = target();
			return { convId: t?.id ?? ctx.getActiveId(), title: t?.title ?? "" };
		},
		store: () => ctx.getClaimStore(),
	};
}

export function createSkillToolHost(ctx: {
	resolveTarget: (ownerId?: string) =>
		| {
				session: {
					resourceLoader: {
						getSkills(): {
							skills: Array<{
								name: string;
								description?: string;
								filePath?: string;
								source?: string;
								scope?: string;
							}>;
						};
					};
				};
		  }
		| undefined;
	getDisabledSkills: () => string[];
	getMaxFileBytes?: () => number;
	ownerId?: string;
}): SkillToolHost {
	return {
		maxFileBytes: ctx.getMaxFileBytes,
		listSkills: () => {
			try {
				const target = ctx.resolveTarget(ctx.ownerId);
				const all = target?.session.resourceLoader.getSkills().skills ?? [];
				const disabled = new Set(ctx.getDisabledSkills());
				return all
					.filter((s) => !disabled.has(s.name))
					.map((s) => ({
						name: s.name,
						description: s.description ?? "",
						filePath: (s as { filePath?: string }).filePath ?? "",
						source: (s as { source?: string }).source,
						scope: (s as { scope?: string }).scope,
					}));
			} catch {
				return [];
			}
		},
	};
}
