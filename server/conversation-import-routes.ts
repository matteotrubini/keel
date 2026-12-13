import type { Express } from "express";
import { renderConversationJsonl, renderConversationMarkdown } from "./conversation-import/export.js";
import {
	applyConversationImport,
	importEngineInfos,
	importNeutralTranscript,
	isImportEngineId,
	scanImportCandidates,
} from "./conversation-import/index.js";

/**
 * 外部引擎对话导入的三个 HTTP 端点。
 *
 * 为什么不用 WS 协议：扫描/导入是**一次性请求**，不参与会话快照；走 HTTP 不需要碰
 * `ClientMessage` 联合类型、出帧闸和拒绝回包注册表，写盘后由客户端发一条既有的
 * `list_sessions` 让各引擎重新列历史，左栏刷新仍是单一来源。
 */
export function registerConversationImportRoutes(app: Express, opts: { dataDir: string }): void {
	app.get("/api/conversation-import/engines", (_req, res) => {
		res.json({ engines: importEngineInfos() });
	});

	app.get("/api/conversation-import/scan", async (req, res) => {
		const engine = req.query.engine;
		if (!isImportEngineId(engine)) {
			res.status(400).json({ error: "unknown engine" });
			return;
		}
		const cwd = typeof req.query.cwd === "string" && req.query.cwd.trim() ? req.query.cwd.trim() : undefined;
		const limitRaw = Number(req.query.limit);
		try {
			const scanned = await scanImportCandidates({
				dataDir: opts.dataDir,
				engine,
				cwd,
				limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
			});
			res.json(scanned);
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	/**
	 * 导出：把一条已导入/本地对话渲染成中性文本（Markdown / 中性 JSONL）。
	 * 与导入共用 `UniversalSessionStore`——同一份历史，两个方向。
	 */

	/**
	 * 中性 JSONL 导入：导出的反函数。文本体小（上限在 `importNeutralTranscript` 里），
	 * 落库走与外部引擎导入同一条路径（同一个 store、同样 `pendingContextRebuild`）。
	 */
	app.post("/api/conversation-import/neutral", async (req, res) => {
		const body = (req.body ?? {}) as { engine?: unknown; cwd?: unknown; text?: unknown; title?: unknown };
		const engine = typeof body.engine === "string" ? body.engine.trim() : "";
		const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
		const text = typeof body.text === "string" ? body.text : "";
		if (!engine || !cwd || !text.trim()) {
			res.status(400).json({ error: "engine, cwd and text are required" });
			return;
		}
		try {
			res.json(
				await importNeutralTranscript({
					dataDir: opts.dataDir,
					engine,
					cwd,
					text,
					...(typeof body.title === "string" ? { title: body.title } : {}),
				}),
			);
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.get("/api/conversation-export", async (req, res) => {
		const engine = typeof req.query.engine === "string" ? req.query.engine.trim() : "";
		const cwd = typeof req.query.cwd === "string" ? req.query.cwd.trim() : "";
		const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
		const format = req.query.format === "jsonl" ? "jsonl" : "md";
		const lang = req.query.lang === "en" ? "en" : "zh";
		if (!engine || !id) {
			res.status(400).json({ error: "engine and id are required" });
			return;
		}
		try {
			const { UniversalSessionStore } = await import("./universal/session-store.js");
			const store = new UniversalSessionStore(opts.dataDir, engine);
			// 按 id 跨项目找：客户端拿到的 `cwd` 是**当前会话**的目录，导入过来的对话可能落在别的项目下。
			const found = store.findConversationById(id);
			if (!found) {
				res.status(404).json({ error: "conversation not found" });
				return;
			}
			const payload = {
				title: found.conv.title,
				engine,
				cwd: found.conv.cwd ?? found.cwd ?? cwd,
				messages: found.conv.messages,
			};
			const text = format === "jsonl" ? renderConversationJsonl(payload) : renderConversationMarkdown(payload, lang);
			const ext = format === "jsonl" ? "jsonl" : "md";
			res.type(format === "jsonl" ? "application/x-ndjson" : "text/markdown");
			if (req.query.download === "1") {
				// 文件名取标题的安全化形式：去路径分隔符与控制字符，空格换下划线。
				const safeTitle = String(found.conv.title || "conversation")
					.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
					.replace(/\s+/g, "_")
					.slice(0, 60);
				res.setHeader("Content-Disposition", `attachment; filename="${safeTitle || "conversation"}.${ext}"`);
			}
			res.send(text);
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/conversation-import/apply", async (req, res) => {
		const body = (req.body ?? {}) as { engine?: unknown; ids?: unknown };
		if (!isImportEngineId(body.engine)) {
			res.status(400).json({ error: "unknown engine" });
			return;
		}
		const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string" && !!id) : [];
		if (ids.length === 0) {
			res.status(400).json({ error: "ids required" });
			return;
		}
		try {
			const result = await applyConversationImport({ dataDir: opts.dataDir, engine: body.engine, externalIds: ids });
			res.json(result);
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});
}
