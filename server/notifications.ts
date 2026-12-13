import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { Express, Request, Response } from "express";
import { openVersionedDoc } from "./core/runtime/versioned-doc.js";

/**
 * 全局持久化通知中心（`<dataDir>/notifications.json`）。
 *
 * 所有来源（定时任务、智能体/Bot、消息渠道/插件、宿主系统）统一通过本服务落盘与广播，
 * 离线期间产生的通知不会丢失；点击通知可携带结构化 `target` 跳转至对应对话、Bot、面板或链接。
 */

export type NotificationLevel = "info" | "success" | "warning" | "error";
export type NotificationSourceKind = "scheduler" | "bot" | "agent" | "plugin" | "channel" | "system";

export type NotificationTarget =
	| {
			kind: "conversation";
			conversationId?: string;
			sessionFile?: string;
			taskId?: string;
			cwd?: string;
	  }
	| {
			kind: "bot";
			botId: string;
	  }
	| {
			kind: "view";
			view: "scheduler" | "devices" | "canvas" | "files" | "chat";
	  }
	| {
			kind: "memory";
			scope?: string;
			path?: string;
	  }
	| {
			kind: "settings";
			tab?: string;
	  }
	| {
			kind: "url";
			url: string;
	  };

export interface NotificationItem {
	id: string;
	title: string;
	body?: string;
	level: NotificationLevel;
	sourceKind: NotificationSourceKind;
	sourceId?: string;
	sourceName?: string;
	target?: NotificationTarget;
	read: boolean;
	createdAt: number;
}

export interface NotificationPushInput {
	title: string;
	body?: string;
	level?: NotificationLevel;
	sourceKind?: NotificationSourceKind;
	sourceId?: string;
	sourceName?: string;
	target?: NotificationTarget;
}

export interface NotificationSnapshot {
	items: NotificationItem[];
	unreadCount: number;
}

interface NotificationsDoc {
	version: 1;
	items: NotificationItem[];
}

const MAX_NOTIFICATIONS = 200;
const VALID_LEVELS = new Set<NotificationLevel>(["info", "success", "warning", "error"]);
const VALID_SOURCES = new Set<NotificationSourceKind>(["scheduler", "bot", "agent", "plugin", "channel", "system"]);
const VALID_VIEWS = new Set(["scheduler", "devices", "canvas", "files", "chat"]);

function sanitizeTarget(raw: unknown): NotificationTarget | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	const kind = String(obj.kind ?? "").trim();
	switch (kind) {
		case "conversation": {
			const conversationId = typeof obj.conversationId === "string" ? obj.conversationId.trim() : "";
			const sessionFile = typeof obj.sessionFile === "string" ? obj.sessionFile.trim() : "";
			const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() : "";
			const cwd = typeof obj.cwd === "string" ? obj.cwd.trim() : "";
			if (!conversationId && !sessionFile && !taskId) return undefined;
			return {
				kind: "conversation",
				...(conversationId ? { conversationId } : {}),
				...(sessionFile ? { sessionFile } : {}),
				...(taskId ? { taskId } : {}),
				...(cwd ? { cwd } : {}),
			};
		}
		case "bot": {
			const botId = typeof obj.botId === "string" ? obj.botId.trim() : "";
			return botId ? { kind: "bot", botId } : undefined;
		}
		case "view": {
			const view = typeof obj.view === "string" ? obj.view.trim() : "";
			return VALID_VIEWS.has(view)
				? { kind: "view", view: view as "scheduler" | "devices" | "canvas" | "files" | "chat" }
				: undefined;
		}
		case "memory": {
			const scope = typeof obj.scope === "string" ? obj.scope.trim() : "";
			const path = typeof obj.path === "string" ? obj.path.trim() : "";
			return {
				kind: "memory",
				...(scope ? { scope } : {}),
				...(path ? { path } : {}),
			};
		}
		case "settings": {
			const tab = typeof obj.tab === "string" ? obj.tab.trim() : "";
			return { kind: "settings", ...(tab ? { tab } : {}) };
		}
		case "url": {
			const url = typeof obj.url === "string" ? obj.url.trim() : "";
			if (!url) return undefined;
			try {
				const parsed = new URL(url);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
				return { kind: "url", url: parsed.toString() };
			} catch {
				return undefined;
			}
		}
		default:
			return undefined;
	}
}

function parseNotificationItem(raw: unknown): NotificationItem | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const id = typeof obj.id === "string" ? obj.id.trim() : "";
	const title = typeof obj.title === "string" ? obj.title.trim() : "";
	if (!id || !title) return null;
	const levelRaw = String(obj.level ?? "info") as NotificationLevel;
	const sourceRaw = String(obj.sourceKind ?? "system") as NotificationSourceKind;
	const body = typeof obj.body === "string" && obj.body.trim() ? obj.body.trim().slice(0, 600) : undefined;
	const sourceId =
		typeof obj.sourceId === "string" && obj.sourceId.trim() ? obj.sourceId.trim().slice(0, 120) : undefined;
	const sourceName =
		typeof obj.sourceName === "string" && obj.sourceName.trim() ? obj.sourceName.trim().slice(0, 80) : undefined;
	const target = sanitizeTarget(obj.target);
	return {
		id,
		title: title.slice(0, 200),
		...(body ? { body } : {}),
		level: VALID_LEVELS.has(levelRaw) ? levelRaw : "info",
		sourceKind: VALID_SOURCES.has(sourceRaw) ? sourceRaw : "system",
		...(sourceId ? { sourceId } : {}),
		...(sourceName ? { sourceName } : {}),
		...(target ? { target } : {}),
		read: obj.read === true,
		createdAt: typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now(),
	};
}

export function notificationsFilePath(dataDir: string): string {
	return join(resolve(dataDir), "notifications.json");
}

function openNotificationsDoc(dataDir: string) {
	return openVersionedDoc<NotificationsDoc>({
		file: notificationsFilePath(dataDir),
		label: "全局通知中心存储",
		versions: [1],
		empty: () => ({ version: 1, items: [] }),
		parse: (obj) => {
			if (obj.version !== 1 || !Array.isArray(obj.items)) return null;
			const items = obj.items
				.map(parseNotificationItem)
				.filter((item): item is NotificationItem => item !== null)
				.slice(0, MAX_NOTIFICATIONS);
			return { version: 1, items };
		},
		serialize: (doc) => ({ version: 1, items: doc.items }),
	});
}

export class NotificationService {
	readonly dataDir: string;
	private items: NotificationItem[];
	private readonly listeners = new Set<(snapshot: NotificationSnapshot) => void>();
	private writeChain: Promise<void> = Promise.resolve();

	constructor(dataDir: string) {
		this.dataDir = resolve(dataDir);
		this.items = openNotificationsDoc(this.dataDir).read().items;
	}

	/** 等待所有排队中的持久化写盘完成（供单测与优雅停机使用）。 */
	flush(): Promise<void> {
		return this.writeChain;
	}

	snapshot(): NotificationSnapshot {
		const unreadCount = this.items.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);
		return { items: [...this.items], unreadCount };
	}

	subscribe(listener: (snapshot: NotificationSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private persistAndEmit(): NotificationSnapshot {
		const payload: NotificationsDoc = { version: 1, items: [...this.items] };
		this.writeChain = this.writeChain
			.then(async () => {
				const handle = openNotificationsDoc(this.dataDir);
				handle.assertWritable();
				await handle.write(payload);
			})
			.catch(() => {
				// 目录被清理或只读时避免未捕获拒绝
			});
		const snap = this.snapshot();
		for (const listener of this.listeners) {
			try {
				listener(snap);
			} catch {}
		}
		return snap;
	}

	push(input: NotificationPushInput): NotificationItem {
		const title = String(input.title ?? "")
			.trim()
			.slice(0, 200);
		if (!title) throw new Error("Notification title is required");
		const body = typeof input.body === "string" && input.body.trim() ? input.body.trim().slice(0, 600) : undefined;
		const level: NotificationLevel = input.level && VALID_LEVELS.has(input.level) ? input.level : "info";
		const sourceKind: NotificationSourceKind =
			input.sourceKind && VALID_SOURCES.has(input.sourceKind) ? input.sourceKind : "system";
		const sourceId =
			typeof input.sourceId === "string" && input.sourceId.trim() ? input.sourceId.trim().slice(0, 120) : undefined;
		const sourceName =
			typeof input.sourceName === "string" && input.sourceName.trim()
				? input.sourceName.trim().slice(0, 80)
				: undefined;
		const target = sanitizeTarget(input.target);

		const item: NotificationItem = {
			id: `ntf_${randomUUID().slice(0, 12)}`,
			title,
			...(body ? { body } : {}),
			level,
			sourceKind,
			...(sourceId ? { sourceId } : {}),
			...(sourceName ? { sourceName } : {}),
			...(target ? { target } : {}),
			read: false,
			createdAt: Date.now(),
		};
		this.items = [item, ...this.items].slice(0, MAX_NOTIFICATIONS);
		this.persistAndEmit();
		return item;
	}

	markRead(id: string): boolean {
		const targetId = String(id ?? "").trim();
		if (!targetId) return false;
		const item = this.items.find((n) => n.id === targetId);
		if (!item) return false;
		if (!item.read) {
			item.read = true;
			this.persistAndEmit();
		}
		return true;
	}

	markAllRead(): number {
		let changed = 0;
		for (const item of this.items) {
			if (!item.read) {
				item.read = true;
				changed++;
			}
		}
		if (changed > 0) this.persistAndEmit();
		return changed;
	}

	remove(id: string): boolean {
		const targetId = String(id ?? "").trim();
		const before = this.items.length;
		this.items = this.items.filter((n) => n.id !== targetId);
		if (this.items.length === before) return false;
		this.persistAndEmit();
		return true;
	}

	clear(): number {
		const count = this.items.length;
		if (count === 0) return 0;
		this.items = [];
		this.persistAndEmit();
		return count;
	}
}

const sharedNotificationServices = new Map<string, NotificationService>();

export function getSharedNotificationService(dataDir: string): NotificationService {
	const key = resolve(dataDir);
	let svc = sharedNotificationServices.get(key);
	if (!svc) {
		svc = new NotificationService(key);
		sharedNotificationServices.set(key, svc);
	}
	return svc;
}

export function disposeSharedNotificationService(dataDir?: string): void {
	if (dataDir) {
		sharedNotificationServices.delete(resolve(dataDir));
		return;
	}
	sharedNotificationServices.clear();
}

export function registerNotificationRoutes(app: Express, service: NotificationService): void {
	app.get("/api/notifications", (_req: Request, res: Response) => {
		const snap = service.snapshot();
		res.json({ ok: true, items: snap.items, unreadCount: snap.unreadCount });
	});

	app.post("/api/notifications", (req: Request, res: Response) => {
		try {
			const body = (req.body ?? {}) as NotificationPushInput;
			const item = service.push(body);
			res.json({ ok: true, item, unreadCount: service.snapshot().unreadCount });
		} catch (err) {
			res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	});

	app.post("/api/notifications/read-all", (_req: Request, res: Response) => {
		const changed = service.markAllRead();
		res.json({ ok: true, changed, unreadCount: service.snapshot().unreadCount });
	});

	app.post("/api/notifications/:id/read", (req: Request, res: Response) => {
		const ok = service.markRead(String(req.params.id ?? ""));
		res.json({ ok, unreadCount: service.snapshot().unreadCount });
	});

	app.delete("/api/notifications/:id", (req: Request, res: Response) => {
		const ok = service.remove(String(req.params.id ?? ""));
		res.json({ ok, unreadCount: service.snapshot().unreadCount });
	});

	app.delete("/api/notifications", (_req: Request, res: Response) => {
		const cleared = service.clear();
		res.json({ ok: true, cleared, unreadCount: 0 });
	});
}
