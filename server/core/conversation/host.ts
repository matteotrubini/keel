/**
 * 宿主门面：外界只通过这里用组件。
 *
 * 装配就是「默认实现 + 你传的覆盖项」，没有容器、没有激活顺序、没有全局单例：
 * `createConversationHost({})` 就能用（内存实现），传 `ports` 就换实现。
 */
import { createDefaultBundleCodec } from "./bundle.js";
import { exportConversation, importConversation } from "./archive.js";
import { createDefaultDigest } from "./digest.js";
import { createDefaultLocator } from "./locator.js";
import { createEngineCatalog } from "./engines/catalog.js";
import { createMemoryStore } from "./ports/store-memory.js";
import { createMemoryFiles } from "./ports/files-memory.js";
import { convertConversation, previewConversion, ConversationNotFoundError } from "./convert.js";
import type { ConversationHooks, ConversationPorts, EngineAdapter, EngineCatalog } from "./ports.js";
import type { ImportResult } from "./archive.js";
import type {
	ConvertPreview,
	ConvertResult,
	ConversationRecord,
	ConversationSummary,
	EngineCapability,
	EngineId,
	HostDump,
	MessageRecord,
} from "./types.js";

export interface ExportBundleOptions {
	password?: string;
	includeTranscript?: boolean;
}

export interface ImportBundleOptions {
	password?: string;
	scope?: string;
}

export interface ConversationApi {
	list(query?: { scope?: string; limit?: number }): Promise<ConversationSummary[]>;
	get(id: string): Promise<ConversationRecord | null>;
	/** 追加消息：时间由组件保证单调，`updatedAt` 同步刷新。 */
	append(id: string, messages: readonly MessageRecord[]): Promise<ConversationRecord>;
	engines(): Promise<EngineCapability[]>;
	/** 预览：会写到哪、会丢什么。不产生任何副作用。 */
	plan(id: string, target: EngineId): Promise<ConvertPreview>;
	convert(id: string, target: EngineId): Promise<ConvertResult>;
	/** 导出归档（双表示：规范日志 + 随行的原生转录）。 */
	exportBundle(id: string, options?: ExportBundleOptions): Promise<Uint8Array>;
	/** 导入归档：同引擎可还原（R 级），否则落记录 + 给交接素材。 */
	importBundle(bytes: Uint8Array, options?: ImportBundleOptions): Promise<ImportResult>;
}

export type ConversationEvent = "saved" | "deleted" | "migrated";

export interface ConversationHost extends ConversationApi {
	on(event: ConversationEvent, listener: (payload: { id: string; engine?: EngineId }) => void): () => void;
	dump(): HostDump;
	dispose(): Promise<void>;
}

export interface ConversationHostConfig {
	/** 只传覆盖项：不传的端口用默认实现（内存）。 */
	ports?: Partial<ConversationPorts>;
	/** 引擎适配器清单；不传 = 空清单（只读/测试场景）。 */
	engines?: readonly EngineAdapter[];
	hooks?: ConversationHooks;
}

/**
 * 同一会话的转换串行化：并发转换同一份会话 = 两份 tmp + 两个 receipt，
 * 最后落盘的那一份会把另一份的记账冲掉。锁只住在门面上，适配器不需要知道。
 */
function createLockTable(): <T>(key: string, run: () => Promise<T>) => Promise<T> {
	const tails = new Map<string, Promise<unknown>>();
	return <T>(key: string, run: () => Promise<T>): Promise<T> => {
		const previous = tails.get(key) ?? Promise.resolve();
		const next = previous.catch(() => {}).then(run);
		tails.set(
			key,
			next.catch(() => {}),
		);
		void next
			.catch(() => {})
			.finally(() => {
				if (tails.get(key) === next) tails.delete(key);
			});
		return next;
	};
}

export function createConversationHost(config: ConversationHostConfig = {}): ConversationHost {
	const defaultFiles = createMemoryFiles();
	const engines: EngineCatalog = createEngineCatalog(config.engines ?? []);
	const ports: ConversationPorts = {
		store: config.ports?.store ?? createMemoryStore(),
		locator: config.ports?.locator ?? createDefaultLocator(),
		engines: config.ports?.engines ?? engines,
		files: config.ports?.files ?? defaultFiles,
		digest: config.ports?.digest ?? createDefaultDigest(),
		bundle: config.ports?.bundle ?? createDefaultBundleCodec(),
	};
	const hooks = config.hooks ?? {};
	const listeners = new Map<ConversationEvent, Set<(payload: { id: string; engine?: EngineId }) => void>>();
	const withLock = createLockTable();
	let disposed = false;

	const emit = (event: ConversationEvent, payload: { id: string; engine?: EngineId }): void => {
		for (const listener of listeners.get(event) ?? []) {
			try {
				listener(payload);
			} catch {
				// 观测回调不许影响主流程。
			}
		}
	};

	const assertLive = (): void => {
		if (disposed) throw new Error("conversation host is disposed");
	};

	return {
		async list(query) {
			assertLive();
			return ports.store.list(query);
		},

		async get(id) {
			assertLive();
			return ports.store.load(id);
		},

		async append(id, messages) {
			assertLive();
			return withLock(id, async () => {
				const record = await ports.store.load(id);
				if (!record) throw new ConversationNotFoundError(id);
				let at = record.messages[record.messages.length - 1]?.at ?? record.createdAt;
				const appended = messages.map((message) => {
					at = message.at > at ? message.at : at + 1;
					return { ...message, at };
				});
				const next: ConversationRecord = {
					...record,
					updatedAt: Date.now(),
					messages: [...record.messages, ...appended],
				};
				await ports.store.save(next);
				emit("saved", { id });
				return next;
			});
		},

		async engines() {
			assertLive();
			return ports.engines.capabilities();
		},

		async plan(id, target) {
			assertLive();
			return previewConversion({ ports, hooks }, id, target);
		},

		async convert(id, target) {
			assertLive();
			return withLock(id, () =>
				convertConversation({ ports, hooks, emit: (event, payload) => emit(event, payload) }, id, target),
			);
		},

		async exportBundle(id, options) {
			assertLive();
			return exportConversation({ ports, hooks }, id, options ?? {});
		},

		async importBundle(bytes, options) {
			assertLive();
			const result = await importConversation({ ports, hooks }, bytes, options ?? {});
			emit("saved", { id: result.id, engine: result.engine });
			return result;
		},

		on(event, listener) {
			const set = listeners.get(event) ?? new Set();
			set.add(listener);
			listeners.set(event, set);
			return () => set.delete(listener);
		},

		dump(): HostDump {
			const used = (name: keyof ConversationPorts, fallback: string): string =>
				config.ports?.[name] ? "custom" : `default:${fallback}`;
			return {
				ports: {
					store: used("store", "memory"),
					locator: used("locator", "default"),
					engines: config.ports?.engines || config.engines ? "custom" : "default:catalog",
					files: used("files", "memory"),
					digest: used("digest", "default"),
					bundle: used("bundle", "default"),
				},
				engines: ports.engines.list().map((adapter) => ({
					id: adapter.id,
					source: Boolean(adapter.source),
					sink: Boolean(adapter.sink),
				})),
			};
		},

		async dispose() {
			disposed = true;
			listeners.clear();
		},
	};
}
