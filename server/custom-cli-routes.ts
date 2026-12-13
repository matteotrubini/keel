import type { Express } from "express";
import { MAX_CUSTOM_CLIS, customCliStore } from "./custom-cli-store.js";
import { StorageBlockedError } from "./core/runtime/versioned-doc.js";

/**
 * 「我的 CLI」的三个 HTTP 端点（列表 / 保存 / 删除）。
 *
 * 为什么走 HTTP 而不是 WS：下拉每次打开读一次、保存一次，都是**一次性请求**，不参与会话快照；
 * 走 HTTP 就不用碰 `ClientMessage` 联合类型、出帧闸与拒绝回包注册表（与 conversation-import 同口径）。
 */
export function registerCustomCliRoutes(app: Express, opts: { dataDir: string }): void {
	const store = () => customCliStore(opts.dataDir);

	app.get("/api/custom-clis", (_req, res) => {
		try {
			res.json({ clis: store().list() });
		} catch (error) {
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.post("/api/custom-clis", async (req, res) => {
		const body = (req.body ?? {}) as { id?: unknown; name?: unknown; executable?: unknown; args?: unknown };
		if (typeof body.executable !== "string" || !body.executable.trim()) {
			res.status(400).json({ error: "executable required" });
			return;
		}
		try {
			const cli = await store().save({
				id: typeof body.id === "string" ? body.id : undefined,
				name: typeof body.name === "string" ? body.name : undefined,
				executable: body.executable,
				args: Array.isArray(body.args) ? body.args.filter((arg): arg is string => typeof arg === "string") : [],
			});
			res.json({ cli, clis: store().list(), limit: MAX_CUSTOM_CLIS });
		} catch (error) {
			if (error instanceof StorageBlockedError) {
				res.status(409).json({ error: error.message });
				return;
			}
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	app.delete("/api/custom-clis/:id", async (req, res) => {
		try {
			const removed = await store().remove(String(req.params.id ?? ""));
			if (!removed) {
				res.status(404).json({ error: "not found" });
				return;
			}
			res.json({ clis: store().list() });
		} catch (error) {
			if (error instanceof StorageBlockedError) {
				res.status(409).json({ error: error.message });
				return;
			}
			res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});
}
