import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnChild, type SpawnedChild } from "./spawn-child.js";
import type { PageCallRequest, PageCallResult } from "./core/runtime/contracts/page.js";
import { Scope } from "./core/runtime/scope.js";

const IDLE_CLOSE_MS = 5 * 60_000;
const LAUNCH_TIMEOUT_MS = 15_000;

interface CdpTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

function findLocalChromiumExecutable(): string | undefined {
	const envPath = process.env.BROWSER_EXECUTABLE?.trim();
	if (envPath && existsSync(envPath)) return envPath;
	const candidates =
		process.platform === "darwin"
			? [
					"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
					"/Applications/Chromium.app/Contents/MacOS/Chromium",
					"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
				]
			: process.platform === "win32"
				? [
						"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
						"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
						"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
						"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					]
				: [
						"/usr/bin/google-chrome",
						"/usr/bin/google-chrome-stable",
						"/usr/bin/chromium",
						"/usr/bin/chromium-browser",
						"/usr/bin/microsoft-edge",
					];
	return candidates.find((p) => existsSync(p));
}

class CdpSession {
	private ws: HeadlessSocket;
	private seq = 0;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private readonly opened: Promise<void>;

	constructor(wsUrl: string, createSocket: (url: string) => HeadlessSocket) {
		this.ws = createSocket(wsUrl);
		this.opened = new Promise<void>((resolve, reject) => {
			this.ws.addEventListener("open", () => resolve(), { once: true });
			this.ws.addEventListener("error", () => reject(new Error("CDP WebSocket connection failed")), { once: true });
		});
		this.ws.addEventListener("message", (ev: { data?: unknown }) => {
			try {
				const data = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
				if (typeof data.id !== "number") return;
				const entry = this.pending.get(data.id);
				if (!entry) return;
				this.pending.delete(data.id);
				if (data.error) entry.reject(new Error(data.error.message || "CDP error"));
				else entry.resolve(data.result);
			} catch {}
		});
		this.ws.addEventListener("close", () => {
			for (const entry of this.pending.values()) entry.reject(new Error("CDP connection closed"));
			this.pending.clear();
		});
	}

	async send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
		await this.opened;
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP ${method} timed out (${timeoutMs}ms)`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v as T);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	close(): void {
		try {
			this.ws.close();
		} catch {}
	}
}

/** 一颗 CDP 连接的最小面（真实实现是浏览器的 `WebSocket`；测试用假的）。 */
export interface HeadlessSocket {
	addEventListener(
		type: "open" | "error" | "message" | "close",
		fn: (ev: { data?: unknown }) => void,
		opts?: { once?: boolean },
	): void;
	send(data: string): void;
	close(): void;
}

/** 依赖接缝：默认全是真实实现；测试注入假的 spawn / http / socket，就能跑完整个生命周期。 */
export interface HeadlessBrowserDeps {
	spawn?: typeof spawnChild;
	http?: (url: string, init?: { method?: string }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
	socket?: (url: string) => HeadlessSocket;
}

/**
 * 零依赖服务端无头浏览器兜底（直接拉起本机 Chrome / Edge / Chromium 并通过原生 CDP 通信）：
 * 当后台任务（如 `scheduler:`）调用 `browser_page` 且当前没有任何在线桌面端/浏览器连接时启用，
 * 按需懒启动，空闲 5 分钟自动关闭。
 *
 * 生命周期 = 一个 `Scope`：进程、CDP 会话、临时 profile 目录、空闲计时器都登记在它上面，
 * 收尾只有 `close()` → `scope.dispose("close")` 一条路；下一次调用再懒建一个新 scope（这就是
 * 「空闲关掉、下次自动拉起」）。空闲计时按**活动**续期，而不是按启动时刻——以前只在启动时 arm 一次，
 * 于是连续用一个超过 5 分钟的页面会被空闲关闭从中间掐掉。
 */
export class HeadlessBrowserFallback {
	private proc: SpawnedChild | null = null;
	private port = 0;
	private userDataDir = "";
	private launchPromise: Promise<number> | null = null;
	private activeTargetId = "";
	private readonly sessions = new Map<string, CdpSession>();
	/** 正在执行的调用数：还有人在飞时不许因空闲关闭（否则会把正在用的页面从中间掐掉）。 */
	private inflight = 0;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private executableUsed = "";
	/** 本次运行期的资源作用域；空闲关闭 = dispose，下一次调用再懒建一个。 */
	private scope: Scope | null = null;
	private stopPromise: Promise<void> | null = null;

	constructor(private readonly deps: HeadlessBrowserDeps = {}) {}

	private startChild(cmd: string, args: string[]): SpawnedChild {
		return (this.deps.spawn ?? spawnChild)({ cmd, args, stdio: ["ignore", "ignore", "pipe"] });
	}

	private http(url: string, init?: { method?: string }) {
		return (this.deps.http ?? fetch)(url, init);
	}

	private socket(url: string): HeadlessSocket {
		return this.deps.socket ? this.deps.socket(url) : (new WebSocket(url) as unknown as HeadlessSocket);
	}

	/**
	 * 取本次运行期的 scope（已关闭就新开一个）。
	 *
	 * 期望的执行顺序 = 停表 → 关 CDP 会话 → 停进程并删临时 profile。scope 是**逆序**回滚，
	 * 所以这里按倒序登记。
	 */
	private runtime(): Scope {
		if (this.scope && !this.scope.disposed) return this.scope;
		const scope = new Scope(undefined, "headless-browser");
		this.scope = scope;
		this.stopPromise = null;
		scope.effect(() => () => {
			const spawned = this.proc;
			const dir = this.userDataDir;
			this.proc = null;
			this.port = 0;
			this.activeTargetId = "";
			this.userDataDir = "";
			this.stopPromise = (async () => {
				if (spawned) await spawned.stop().catch(() => {});
				if (dir) {
					try {
						rmSync(dir, { recursive: true, force: true });
					} catch {}
				}
			})();
		});
		scope.effect(() => () => {
			for (const session of this.sessions.values()) session.close();
			this.sessions.clear();
		});
		scope.effect(() => () => {
			if (this.idleTimer) {
				clearTimeout(this.idleTimer);
				this.idleTimer = null;
			}
		});
		return scope;
	}

	/** 每次活动续期；还有调用在飞时不排关闭。 */
	private touch(): void {
		const scope = this.scope;
		if (!scope || scope.disposed) return;
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (this.inflight > 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			void this.close();
		}, IDLE_CLOSE_MS);
		this.idleTimer.unref?.();
	}

	private async ensureLaunched(): Promise<number> {
		if (this.scope?.disposed) this.scope = null;
		const scope = this.runtime();
		if (this.proc && !this.proc.child.killed && this.port > 0) {
			this.touch();
			return this.port;
		}
		if (this.launchPromise) return this.launchPromise;

		this.launchPromise = this.launch(scope).finally(() => {
			this.launchPromise = null;
		});

		return this.launchPromise;
	}

	private launch(scope: Scope): Promise<number> {
		return new Promise<number>((resolve, reject) => {
			const executable = findLocalChromiumExecutable();
			if (!executable) {
				reject(new Error("未在本机找到 Chrome / Edge / Chromium 可执行文件，且当前没有在线桌面端连接"));
				return;
			}
			this.executableUsed = executable;
			const dir = mkdtempSync(join(tmpdir(), "keel-headless-"));
			this.userDataDir = dir;
			const args = [
				"--headless=new",
				"--remote-debugging-port=0",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-gpu",
				"--no-sandbox",
				"--disable-dev-shm-usage",
				`--user-data-dir=${dir}`,
				"about:blank",
			];
			const spawned = this.startChild(executable, args);
			this.proc = spawned;
			const child = spawned.child;
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				void this.close();
				reject(new Error("启动本机无头浏览器超时"));
			}, LAUNCH_TIMEOUT_MS);
			// 启动期也在 scope 里：关掉时不留一个还在等 15 秒的计时器，也不让调用方无限等。
			scope.effect(() => () => {
				clearTimeout(timer);
				if (settled) return;
				settled = true;
				reject(new Error("无头浏览器已关闭"));
			});

			const onData = (chunk: Buffer) => {
				if (settled) return;
				const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chunk.toString("utf8"));
				if (!m) return;
				settled = true;
				this.port = Number(m[1]);
				this.touch();
				resolve(this.port);
			};
			child.stderr?.on("data", onData);

			const onError = (err: Error) => {
				if (settled) return;
				settled = true;
				void this.close();
				reject(err);
			};
			child.once("error", onError);

			const onExit = () => {
				if (!settled) {
					settled = true;
					reject(new Error("本机无头浏览器启动后立即退出"));
				}
				this.proc = null;
				this.port = 0;
			};
			child.once("exit", onExit);
			scope.effect(() => () => {
				child.stderr?.off?.("data", onData);
				child.off?.("error", onError);
				child.off?.("exit", onExit);
			});
		});
	}

	private async listTargets(): Promise<CdpTarget[]> {
		const port = await this.ensureLaunched();
		const res = await this.http(`http://127.0.0.1:${port}/json/list`);
		const all = (await res.json()) as CdpTarget[];
		return all.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
	}

	private async createTarget(url = "about:blank"): Promise<CdpTarget> {
		const port = await this.ensureLaunched();
		const res = await this.http(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
		if (res.ok) return (await res.json()) as CdpTarget;
		const fallback = await this.http(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`);
		return (await fallback.json()) as CdpTarget;
	}

	private async sessionFor(target?: string, createIfEmpty = false): Promise<{ info: CdpTarget; cdp: CdpSession }> {
		let targets = await this.listTargets();
		if (targets.length === 0 && createIfEmpty) {
			targets = [await this.createTarget("about:blank")];
		}
		if (targets.length === 0) {
			throw new Error("无头浏览器当前没有打开的页面，请先调用 goto(url)");
		}
		const picked =
			(target ? targets.find((t) => t.id === target || t.url === target || t.url.startsWith(target)) : undefined) ??
			(this.activeTargetId ? targets.find((t) => t.id === this.activeTargetId) : undefined) ??
			targets[0]!;
		this.activeTargetId = picked.id;
		// 页面已经不在的会话跟着回收：以前按 targetId 只增不减，旧 WebSocket 一直挂在 map 里。
		for (const [id, session] of [...this.sessions]) {
			if (targets.some((t) => t.id === id)) continue;
			session.close();
			this.sessions.delete(id);
		}
		let cdp = this.sessions.get(picked.id);
		if (!cdp) {
			cdp = new CdpSession(picked.webSocketDebuggerUrl!, (url) => this.socket(url));
			this.sessions.set(picked.id, cdp);
		}
		return { info: picked, cdp };
	}

	private async evalInPage<T = unknown>(cdp: CdpSession, expression: string, timeoutMs = 30_000): Promise<T> {
		const res = await cdp.send<{
			result?: { value?: T };
			exceptionDetails?: { text?: string; exception?: { description?: string } };
		}>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Page script error");
		}
		return res.result?.value as T;
	}

	async handle(req: PageCallRequest, signal: { aborted?: boolean }): Promise<PageCallResult> {
		if (signal?.aborted) return { ok: false, error: "Page call aborted" };
		// 一次调用 = 一次租约：在飞期间不排空闲关闭，结束时才重新开始计时。
		this.inflight++;
		this.touch();
		try {
			const args = (req.args ?? {}) as Record<string, unknown>;
			const timeout = typeof req.timeoutMs === "number" ? req.timeoutMs : 30_000;
			const op = req.op;

			if (op === "status") {
				const targets = await this.listTargets();
				return {
					ok: true,
					result: {
						connected: true,
						mode: "headless",
						tabs: targets.length,
						executable: this.executableUsed,
					},
				};
			}

			if (op === "pages") {
				const targets = await this.listTargets();
				return {
					ok: true,
					result: {
						mode: "headless",
						pages: targets.map((t, idx) => ({
							tabId: t.id,
							url: t.url,
							title: t.title,
							active: t.id === this.activeTargetId || (idx === 0 && !this.activeTargetId),
						})),
					},
				};
			}

			if (op === "goto") {
				const url = String(args.url ?? "").trim();
				if (!url) return { ok: false, error: "goto 需要提供 url" };
				const { cdp } = await this.sessionFor(req.target, true);
				await cdp.send("Page.enable", {}, timeout);
				await cdp.send("Page.navigate", { url }, timeout);
				// 等待 DOM 就绪
				await this.evalInPage(
					cdp,
					`new Promise((resolve) => {
						if (document.readyState === 'complete' || document.readyState === 'interactive') return resolve(true);
						const done = () => resolve(true);
						document.addEventListener('DOMContentLoaded', done, { once: true });
						setTimeout(done, 5000);
					})`,
					timeout,
				);
				const meta = await this.evalInPage<{ url: string; title: string }>(
					cdp,
					"({ url: location.href, title: document.title })",
					timeout,
				);
				return { ok: true, result: meta };
			}

			const { cdp } = await this.sessionFor(req.target, false);

			if (op === "read") {
				const what = String(args.what ?? "text");
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				const all = args.all === true;
				const result = await this.evalInPage(
					cdp,
					`(() => {
						const what = ${JSON.stringify(what)};
						const sel = ${JSON.stringify(selector)};
						const all = ${JSON.stringify(all)};
						if (what === 'url') return { url: location.href };
						if (what === 'title') return { title: document.title };
						if (what === 'query' && sel) {
							const els = Array.from(document.querySelectorAll(sel));
							const items = (all ? els : els.slice(0, 1)).map((el) => (el.innerText || el.textContent || '').trim());
							return { count: els.length, items };
						}
						if (what === 'html') {
							if (sel) {
								const el = document.querySelector(sel);
								if (!el) throw new Error('Element not found: ' + sel);
								return { html: el.innerHTML };
							}
							return { html: document.documentElement.outerHTML };
						}
						if (sel) {
							const el = document.querySelector(sel);
							if (!el) throw new Error('Element not found: ' + sel);
							return { url: location.href, title: document.title, text: el.innerText || el.textContent || '' };
						}
						return { url: location.href, title: document.title, text: document.body ? document.body.innerText : '' };
					})()`,
					timeout,
				);
				return { ok: true, result };
			}

			if (op === "click") {
				const selector = String(args.selector ?? "").trim();
				if (!selector) return { ok: false, error: "click 需要提供 selector" };
				const index = typeof args.index === "number" && args.index >= 0 ? Math.floor(args.index) : 0;
				await this.evalInPage(
					cdp,
					`(() => {
						const els = document.querySelectorAll(${JSON.stringify(selector)});
						const el = els[${index}];
						if (!el) throw new Error('Element not found');
						el.click();
						return true;
					})()`,
					timeout,
				);
				return { ok: true, result: { clicked: selector, index } };
			}

			if (op === "type") {
				const selector = String(args.selector ?? "").trim();
				const text = String(args.text ?? "");
				if (!selector) return { ok: false, error: "type 需要提供 selector" };
				await this.evalInPage(
					cdp,
					`(() => {
						const el = document.querySelector(${JSON.stringify(selector)});
						if (!el) throw new Error('Element not found');
						el.focus();
						el.value = ${JSON.stringify(text)};
						el.dispatchEvent(new Event('input', { bubbles: true }));
						el.dispatchEvent(new Event('change', { bubbles: true }));
						return true;
					})()`,
					timeout,
				);
				return { ok: true, result: { typed: selector } };
			}

			if (op === "scroll") {
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				await this.evalInPage(
					cdp,
					selector
						? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: 'center' }); })()`
						: `window.scrollBy(0, Math.floor(window.innerHeight * 0.8))`,
					timeout,
				);
				return { ok: true, result: { scrolled: selector || "window" } };
			}

			if (op === "wait") {
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				const text = typeof args.text === "string" ? args.text : "";
				if (!selector && !text) return { ok: false, error: "wait 需要提供 selector 或 text" };
				await this.evalInPage(
					cdp,
					`new Promise((resolve, reject) => {
						const sel = ${JSON.stringify(selector)};
						const needle = ${JSON.stringify(text)};
						const deadline = Date.now() + ${timeout};
						const check = () => {
							if (sel && document.querySelector(sel)) return resolve({ matched: sel });
							if (needle && (document.body?.innerText || '').includes(needle)) return resolve({ matchedText: needle });
							if (Date.now() >= deadline) return reject(new Error('Wait timed out'));
							setTimeout(check, 150);
						};
						check();
					})`,
					timeout + 1000,
				);
				return { ok: true, result: selector ? { matched: selector } : { matchedText: text } };
			}

			if (op === "eval") {
				const code = String(args.code ?? "");
				if (!code.trim()) return { ok: false, error: "eval 需要提供 code" };
				const value = await this.evalInPage(cdp, code, timeout);
				return { ok: true, result: { value } };
			}

			if (op === "shot") {
				const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, timeout);
				return {
					ok: true,
					result: {
						image: {
							dataUrl: `data:image/png;base64,${shot.data}`,
							mimeType: "image/png",
						},
					},
				};
			}

			if (op === "snapshot") {
				const snap = await this.evalInPage(
					cdp,
					"({ title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 8000) })",
					timeout,
				);
				return { ok: true, result: snap };
			}

			return { ok: false, error: `无头浏览器不支持操作：${op}` };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		} finally {
			this.inflight--;
			if (this.inflight === 0) this.touch();
		}
	}

	/**
	 * 收尾的**唯一出口**：`scope.dispose("close")` 负责清定时器、关 CDP 会话、停进程、删临时 profile；
	 * 这里只等那份异步收尾落地，所以重复调用是幂等的。
	 */
	async close(): Promise<void> {
		const scope = this.scope;
		this.scope = null;
		scope?.dispose("close");
		const stopping = this.stopPromise;
		this.stopPromise = null;
		if (stopping) await stopping;
	}
}
