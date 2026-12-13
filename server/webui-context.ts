import {
	initTheme,
	Theme,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui";
import type { ServerMessage } from "./protocol.js";
import { UiDialogTable } from "./core/runtime/domains/ui-bridge/dialogs.js";
import { UiOverlayTable } from "./core/runtime/domains/ui-bridge/overlays.js";
import { VirtualTuiBridge } from "./virtual-tui.js";

// Ensure global theme is initialized so extensions calling getSettingsListTheme(),
// getMarkdownTheme(), or touching global `theme` proxy don't throw.
try {
	initTheme("dark", false);
} catch {}

const WIDGET_WIDTH = 80;

const ANSI_RE = /\[[0-9:;<=>?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

export const mockThemeProxy = new Proxy(
	{
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		strikethrough: (text: string) => text,
		dim: (text: string) => text,
		getThinkingBorderColor: (_level: string) => (text: string) => text,
		getBashModeBorderColor: () => (text: string) => text,
	},
	{
		get(target, prop) {
			if (prop in target) return (target as Record<string, unknown>)[prop as string];
			return (...args: unknown[]) => {
				const text = args[args.length - 1];
				return typeof text === "string" ? text : "";
			};
		},
	},
) as unknown as Theme;

const mockTui = new Proxy(
	{
		requestRender: () => {},
		render: () => {},
	},
	{
		get(target, prop) {
			if (prop in target) return (target as Record<string, unknown>)[prop as string];
			return () => {};
		},
	},
);

interface WidgetEntry {
	render: (width: number) => string[] | undefined;
	dispose?: () => void;
	/** 原始 key（快照下发给前端的那个名字）。 */
	key: string;
	/**
	 * 归属会话：`null` = 全局（根 context 与内置 markers 写的，每个会话都可见）。
	 *
	 * 这个字段只回答「**投给哪一屏**」，不回答「**活多久**」：条目的寿命归写者
	 * （`forConversation(convId)` 的门面 ≈ 那条会话的扩展绑定），释放只有
	 * `releaseConversation()` 与 `dispose()` 两个出口。把两者混成一个字段就是 issue #1130。
	 */
	convId: string | null;
}

interface StatusEntry {
	text: string;
	/** 同 `WidgetEntry.convId`：只决定可见范围，不决定寿命。 */
	convId: string | null;
}

/** 同一 key 在不同会话里是不同条目，内部 id 用会话前缀区分。 */
function entryId(convId: string | null, key: string): string {
	return `${convId ?? "\u0000global"}\u0000${key}`;
}

/** 内部 id 里前缀后面的原始 key（`entryId` 的唯一反解码处）。 */
function keyOfEntryId(id: string): string {
	return id.slice(id.lastIndexOf("\u0000") + 1);
}

function defineThemeAccessor(context: object): void {
	Object.defineProperty(context, "theme", {
		get(): Theme {
			const key = Symbol.for("@earendil-works/pi-coding-agent:theme");
			const current = (globalThis as Record<symbol, unknown>)[key];
			return (current as Theme) ?? mockThemeProxy;
		},
		enumerable: true,
		configurable: true,
	});
}

export class WebUIContext {
	declare readonly theme: Theme;
	private widgets = new Map<string, WidgetEntry>();
	private lastLines = new Map<string, string[]>();
	private emit: (msg: ServerMessage) => void;
	private headless: boolean;
	/** 当前（浏览器正在看的）对话：编辑器 / widget 快照只发这个会话的。 */
	private activeConversationId: () => string | null;
	/**
	 * 前端最后一次被告知的会话（widgets / statuses 任一路推送都会更新）。
	 * 切换会话时必须强推一次（哪怕新会话没有任何 widget，
	 * 否则前端会把上一个会话的清单继续挂在面板上）；undefined = 还没跑过第一次 refresh，
	 * 那一次不发消息（启动时 attachSink 会发完整快照，别在空上下文上制造噪音）。
	 */
	private lastSeenConv: string | null | undefined = undefined;

	/**
	 * dialog / overlay 的挂起表：**实现在内核**（`domains/ui-bridge/`），这里只是持有实例——
	 * 扩展开出来的 dialog 与内核 handler `resolveDialog` 必须打在同一份表上，否则回包永远兑不了。
	 */
	readonly overlays = new UiOverlayTable();
	readonly dialogs: UiDialogTable;

	constructor(
		emit: (msg: ServerMessage) => void,
		options: { headless?: boolean; activeConversationId?: () => string | null } = {},
	) {
		defineThemeAccessor(this);
		this.headless = options.headless === true;
		this.activeConversationId = options.activeConversationId ?? (() => null);
		this.emit = this.headless ? () => {} : emit;
		// headless 的 dialog 不进表、不等浏览器（子代理 / 后台会话）：这是老实现就有的语义，表里有闸。
		this.dialogs = new UiDialogTable({ emit: this.emit, headless: this.headless });
	}

	static headless(): WebUIContext {
		return new WebUIContext(() => {}, { headless: true });
	}

	/** 当前会话 id（空串 = 还没有会话）。 */
	private activeConversation(): string | null {
		const id = this.activeConversationId();
		return id ? id : null;
	}

	/**
	 * 给某个对话的扩展用的 UI 门面：`setWidget` / `setStatus` 打上会话归属，
	 * 快照只发当前会话的（加全局的），切会话不会把上一个会话的 widget 留在面板里。
	 *
	 * 这也是**寿命契约的一半**：门面写下的条目归那条对话的扩展绑定所有，绑定结束（内核
	 * `SessionRegistry.onClosed`）就沿 `releaseConversation()` 释放。拿门面当“进程级写入”用
	 * （写在某条会话名下、却指望它比那条会话活得久）就会丢，那是写者的错，不是宿主的。
	 *
	 * 必须是 **own 属性覆盖**而不是 Proxy：SDK 拿到 uiContext 就 `{...ui}` 复制一遍再交给扩展
	 * （`core/extensions/runner.js` 的 `wrapUIPromptContext`），Proxy 的拦截在 spread 后会丢。
	 */
	forConversation(convId: string): ExtensionUIContext {
		return {
			...this,
			setWidget: ((key: string, content: unknown, options?: unknown) =>
				this.mountWidget(convId, key, content, options)) as ExtensionUIContext["setWidget"],
			setStatus: ((key: string, text: string | undefined) =>
				this.mountStatus(convId, key, text)) as ExtensionUIContext["setStatus"],
		} as unknown as ExtensionUIContext;
	}

	/** 内置 widget（markers）：全局条目，每个会话都显示，内容由渲染时自己读当前会话。 */
	setDynamicWidget(key: string, lines: () => string[]): void {
		this.widgets.set(entryId(null, key), { key, convId: null, render: () => lines() });
		this.lastLines.delete(entryId(null, key));
		this.push();
	}

	/**
	 * 根 context 上的 setWidget / setStatus：**全局条目**（TUI 语义 —— 那里的状态栏与 widget 是进程级的）。
	 *
	 * 进程级写者（只写一次、值不变就不重写的插件）由此不会被某条对话的生死带走；而「上一个会话的清单
	 * 留在面板里」（issue #952）的成因是**扩展拿到根 context**，那条路已经收口：会话级扩展一律经
	 * `uiContextFor(convId)` → `forConversation(convId)` 拿门面（`server/core/runtime/app/engine-sessions.ts`）。
	 * 反过来说：谁要是把根 context 又塞进一条会话的 `bindExtensions`，串台就会从这条路回来。
	 */
	setWidget: ExtensionUIContext["setWidget"] = (key, content, options) => {
		this.mountWidget(null, key, content, options);
	};

	private mountWidget(convId: string | null, key: string, content: unknown, options?: unknown): void {
		void options;
		if (this.headless) return;
		const id = entryId(convId, key);
		if (content === undefined) {
			this.widgets.get(id)?.dispose?.();
			this.widgets.delete(id);
			this.lastLines.delete(id);
			this.push();
			return;
		}
		if (typeof content === "function") {
			let comp: { render?: (w: number) => string[] | undefined; dispose?: () => void } | undefined;
			try {
				comp = (content as (tui: unknown, theme: unknown) => unknown)(
					mockTui as never,
					mockThemeProxy as never,
				) as typeof comp;
			} catch {
				comp = undefined;
			}
			this.widgets.get(id)?.dispose?.();
			this.widgets.set(id, { key, convId, render: (w) => comp?.render?.(w), dispose: comp?.dispose });
		} else {
			this.widgets.get(id)?.dispose?.();
			this.widgets.set(id, { key, convId, render: () => content as string[] });
		}
		this.push();
	}

	private mountStatus(convId: string | null, key: string, text: string | undefined): void {
		const id = entryId(convId, key);
		if (text === undefined || text === "") {
			this.statuses.delete(id);
		} else {
			const clean = stripAnsi(text);
			if (clean === "") this.statuses.delete(id);
			else this.statuses.set(id, { text: clean, convId });
		}
		this.pushStatuses();
	}

	/** 只留下当前会话的条目 + 全局条目（别的会话的 widget 不该出现在这一屏）。 */
	private visible<T extends { convId: string | null }>(entries: [string, T][], active: string | null): [string, T][] {
		return entries.filter(([, entry]) => entry.convId === null || entry.convId === active);
	}

	/**
	 * 某条对话（`null` = 全局）名下现在有多少条目 —— **不经投影**，供宿主自检 / 回归用。
	 *
	 * 这个数的不变量就是 issue #1130 的契约：它只随**写入**与**释放**（`releaseConversation` /
	 * `dispose`）变，推帧 / 切会话 / 重连一律不减少它。
	 */
	entryCount(conversationId: string | null): number {
		let count = 0;
		for (const entry of this.widgets.values()) if (entry.convId === conversationId) count += 1;
		for (const entry of this.statuses.values()) if (entry.convId === conversationId) count += 1;
		return count;
	}

	/**
	 * 只做**投影**：当前会话变了强制推一次（切到没有 widget 的会话也要把面板清空），否则重渲染可见条目、
	 * 内容变了才发帧。
	 *
	 * 这里**不回收任何条目**。条目的寿命归写者：写它的是哪条会话的扩展绑定，那条绑定结束才释放
	 * （`releaseConversation()` / `dispose()`）。按「会话还在不在注册表里」顺手删是在销毁**唯一副本** ——
	 * SDK 的 `setStatus` / `setWidget` 没有读回、也没有失效通知，扩展连自己那份 UI 被删了都不知道
	 * （issue #1130）。而且这个谓词会被几十个语义无关的事件采样（列表变化 / 投递一轮 / 过户……），
	 * 采样为假的时刻并不等于写者死亡。
	 */
	refresh(): void {
		const active = this.activeConversation();
		const switched = this.lastSeenConv !== undefined && this.lastSeenConv !== active;
		this.lastSeenConv = active;
		if (switched) {
			// widget 与 status 是两块独立的推送（前端各自一个 state），切换会话两样都得重推一遍
			this.push();
			this.pushStatuses();
			return;
		}
		let changed = false;
		for (const [id, w] of this.visible([...this.widgets.entries()], active)) {
			let lines: string[] | undefined;
			try {
				lines = w.render(WIDGET_WIDTH);
			} catch {
				lines = undefined;
			}
			const prev = this.lastLines.get(id);
			if (JSON.stringify(lines ?? null) !== JSON.stringify(prev ?? null)) {
				this.lastLines.set(id, lines ?? []);
				changed = true;
			}
		}
		if (changed) this.push();
	}

	/** 连接初始化 / 重连时把当前会话可见的 widgets 与 statuses 同步给新连接（纯投影，不动条目）。 */
	syncCurrent(): void {
		const active = this.activeConversation();
		if (this.visible([...this.widgets.entries()], active).length > 0) this.push();
		if (this.visible([...this.statuses.entries()], active).length > 0) this.pushStatuses();
	}

	/**
	 * 一条对话的扩展绑定结束了（内核 `SessionRegistry.onClosed`：退役 / 容量淘汰 / 删除 / 过户离开）：
	 * 它写下的条目到此为止。**这是 `dispose()` 之外唯一会删条目的地方**。
	 *
	 * 判据是「写者死了」，不是「读的那一屏现在看不到它」：只有内核知道会话真的结束（那是事件，
	 * 单调、可观测），快照层只能看到「注册表里暂时没有」这种采样值（可能只是重建中途）。
	 */
	releaseConversation(convId: string): void {
		// 先收集再回收：遍历中删同一个 Map 虽然合法，但边渲染边改的两份列表（widgets / statuses）
		// 分开写才看得清“哪一步做了什么”，也避开了 iterable 里改集合的隐患。
		const deadWidgets = Array.from(this.widgets).filter(([, entry]) => entry.convId === convId);
		const deadStatuses = Array.from(this.statuses).filter(([, entry]) => entry.convId === convId);
		if (deadWidgets.length === 0 && deadStatuses.length === 0) return;
		for (const [id, entry] of deadWidgets) {
			try {
				entry.dispose?.();
			} catch {}
			this.widgets.delete(id);
			this.lastLines.delete(id);
		}
		for (const [id] of deadStatuses) this.statuses.delete(id);
		// 被释放的就是当前这一屏才需要重推；别的会话的条目本来就没在屏幕上。
		if (this.activeConversation() === convId) {
			this.push();
			this.pushStatuses();
		}
	}

	/**
	 * 同一条对话在本 context 内换了 id（重映射）：条目跟着搬，不重写、不丢。
	 * 跨客户端的过户（目标 context 是另一份 `WebUIContext`）不走这里 —— 那条路的 UI 搬迁仍是缺口，
	 * 见 `docs/architecture-runtime.md` 的「widget / status 的归属与寿命」。
	 */
	transferConversation(from: string, to: string): void {
		if (from === to) return;
		// 先收集再搬：搬的过程会往同一个 Map 里插新 key，边遍历边插会重新访问到刚搬过去的条目。
		const movingWidgets = Array.from(this.widgets).filter(([, entry]) => entry.convId === from);
		const movingStatuses = Array.from(this.statuses).filter(([, entry]) => entry.convId === from);
		if (movingWidgets.length === 0 && movingStatuses.length === 0) return;
		for (const [id, entry] of movingWidgets) {
			const lines = this.lastLines.get(id);
			this.widgets.delete(id);
			this.lastLines.delete(id);
			const next = entryId(to, entry.key);
			this.widgets.set(next, { ...entry, convId: to });
			if (lines) this.lastLines.set(next, lines);
		}
		for (const [id, entry] of movingStatuses) {
			this.statuses.delete(id);
			this.statuses.set(entryId(to, keyOfEntryId(id)), { text: entry.text, convId: to });
		}
		// 无条件重推：搬完之后的投影可能整屏变了（活动会话还是旧 id 的话，它现在就应该空了）。
		// 调用方接下来会 `refresh()` / 推帧，那次会按新活动指针再校正一次（`lastSeenConv` 对不上就强推）。
		this.push();
		this.pushStatuses();
	}

	private push(): void {
		this.lastSeenConv = this.activeConversation();
		this.emit({ type: "widgets", widgets: this.snapshot() });
	}

	snapshot(): { key: string; lines: string[] }[] {
		const active = this.activeConversation();
		return this.visible([...this.widgets.entries()], active).map(([id, w]) => {
			let lines: string[] | undefined;
			try {
				lines = w.render(WIDGET_WIDTH);
			} catch {
				lines = undefined;
			}
			const clean = lines?.map(stripAnsi) ?? undefined;
			this.lastLines.set(id, clean ?? []);
			return { key: w.key, lines: clean ?? [] };
		});
	}

	notify = (message: string, type?: "info" | "warning" | "error", messageEn?: string): void => {
		this.emit({ type: "notice", level: type ?? "info", text: message, textEn: messageEn });
	};

	private statuses = new Map<string, StatusEntry>();

	/** 根 context 上的 setStatus：全局条目（理由同 `setWidget` 上面那段）。 */
	setStatus = (key: string, text: string | undefined): void => {
		this.mountStatus(null, key, text);
	};

	private pushStatuses(): void {
		const active = this.activeConversation();
		// 推送过 statuses 也算「前端看到的是这个会话」，否则切会话时 first-switch 判定会漏一次
		this.lastSeenConv = active;
		this.emit({
			type: "statuses",
			statuses: this.visible([...this.statuses.entries()], active).map(([id, v]) => ({
				key: keyOfEntryId(id),
				text: v.text,
			})),
		});
	}

	statusSnapshot(): { key: string; text: string | undefined }[] {
		const active = this.activeConversation();
		return this.visible([...this.statuses.entries()], active).map(([id, v]) => ({
			key: keyOfEntryId(id),
			text: v.text,
		}));
	}

	select = (
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions & { code?: { content: string; language?: string; hasRisk?: boolean } },
	): Promise<string | undefined> =>
		this.openDialog("select", title, [options], opts?.code) as Promise<string | undefined>;
	confirm = (
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions & { code?: { content: string; language?: string; hasRisk?: boolean } },
	): Promise<boolean> => this.openDialog("confirm", title, [message], opts?.code) as Promise<boolean>;
	input = (
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions & { code?: { content: string; language?: string; hasRisk?: boolean } },
	): Promise<string | undefined> =>
		this.openDialog("input", title, [placeholder ?? ""], opts?.code) as Promise<string | undefined>;

	private openDialog(
		kind: "select" | "confirm" | "input",
		title: string,
		args: unknown[],
		code?: { content: string; language?: string; hasRisk?: boolean },
	): Promise<string | boolean | null> {
		return this.dialogs.open(kind, title, args, code ? { code } : {});
	}

	resolveDialog(id: number, value: string | boolean | null): void {
		this.dialogs.resolve(id, value);
	}

	cancelPendingDialogs(): void {
		this.dialogs.cancelAll();
	}

	custom = async <T>(
		factory: (
			tui: any,
			theme: Theme,
			keybindings: any,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> => {
		if (this.headless) {
			options?.onHandle?.({
				hide: () => {},
				setHidden: () => {},
				isHidden: () => false,
				focus: () => {},
				unfocus: () => {},
				isFocused: () => false,
				getBounds: () => undefined,
			});
			return Promise.resolve(undefined as unknown as T);
		}

		// overlay 的 id 由内核表发（唯一分配者）；bridge 里那份 id 只用于日志，取值相同。
		let bridge: VirtualTuiBridge<T> | undefined;
		const id = this.overlays.register({
			feedInput: (data) => bridge?.feedInput(data),
			resize: (cols, rows) => bridge?.resize(cols, rows),
			cancel: () => bridge?.cancel(),
		});
		bridge = new VirtualTuiBridge<T>({
			id,
			onRender: (ansi) => {
				this.emit({ type: "tui_overlay_render", id, ansi });
			},
			onClose: () => {
				// 表里已经摘过（`cancel` 先摘再调），这里只是幂等地再护一道。
				this.overlays.remove(id);
				this.emit({ type: "tui_overlay_close", id });
			},
		});

		if (options?.onHandle) {
			options.onHandle(bridge.createOverlayHandle());
		}

		try {
			const compResult = factory(bridge.createTuiFacade(), this.theme, bridge.keybindings, (result) =>
				bridge.done(result),
			);
			const comp = compResult instanceof Promise ? await compResult : compResult;
			if (comp) {
				bridge.setComponent(comp);
			}
			if (!bridge.isClosed) {
				this.emit({
					type: "tui_overlay_open",
					id,
					cols: bridge.cols,
					rows: bridge.rows,
					initialAnsi: bridge.getInitialAnsi(),
				});
			}
		} catch (err) {
			bridge.fail(err);
		}

		return bridge.promise;
	};

	handleTuiOverlayInput(id: number, data: string): void {
		this.overlays.input(id, data);
	}

	handleTuiOverlayResize(id: number, cols: number, rows: number): void {
		this.overlays.resize(id, cols, rows);
	}

	handleTuiOverlayCancel(id: number): void {
		this.overlays.cancel(id);
	}

	onTerminalInput = (): (() => void) => () => {};
	setWorkingMessage = (): void => {};
	setWorkingVisible = (): void => {};
	setWorkingIndicator = (): void => {};
	setHiddenThinkingLabel = (): void => {};
	setFooter = (): void => {};
	setHeader = (): void => {};
	setTitle = (): void => {};
	pasteToEditor = (): void => {};
	setEditorText = (): void => {};
	getEditorText = (): string => "";
	editor = async (): Promise<string | undefined> => undefined;
	addAutocompleteProvider = (): void => {};
	setEditorComponent = (): void => {};
	getEditorComponent = (): undefined => undefined;
	getAllThemes = (): { name: string; path: string | undefined }[] => [];
	getTheme = (_name: string): Theme | undefined => undefined;
	setTheme = (themeOrName: string | Theme): { success: boolean; error?: string } => {
		try {
			const name = typeof themeOrName === "string" ? themeOrName : themeOrName.name;
			if (name) {
				initTheme(name, false);
				return { success: true };
			}
			return { success: false, error: "Theme name missing" };
		} catch (err) {
			return { success: false, error: (err as Error).message };
		}
	};
	getToolsExpanded = (): boolean => false;
	setToolsExpanded = (): void => {};

	dispose(): void {
		for (const w of this.widgets.values()) {
			try {
				w.dispose?.();
			} catch {}
		}
		this.widgets.clear();
		this.statuses.clear();
		this.lastLines.clear();
		// 断开 / 关对话：挂起的 dialog 全部兑现成 `null`，overlay 全部取消（漏一条就是一个永不 settle 的 Promise）。
		this.dialogs.cancelAll();
		this.overlays.cancelAll();
	}
}
