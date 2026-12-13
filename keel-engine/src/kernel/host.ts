import { missingServiceError, MissingServiceError } from "./errors.js";
import { resolveProfile } from "./profile.js";
import type {
	BailEventMap,
	CleanupFn,
	CoreEventMap,
	HostDump,
	PluginContext,
	PluginDef,
	ProfilePatch,
	ProfileRowDump,
	ServiceKey,
	ServiceMap,
	WaterfallEventMap,
} from "./types.js";

/**
 * 按 `provides` / `requires` 对激活插件做拓扑排序：
 * - 缺必需服务：启动即抛错（fail-fast）；
 * - 存在循环依赖：启动即抛错并给出环上节点；
 * - 无依赖约束时保持 Profile 声明顺序。
 */
function sortPlugins(plugins: readonly PluginDef[], preProvided: ReadonlySet<string>): PluginDef[] {
	const providerOf = new Map<string, string>();
	for (const plugin of plugins) {
		for (const svc of plugin.provides ?? []) {
			if (providerOf.has(svc)) {
				throw new Error(
					`Service "${svc}" is provided by multiple plugins: "${providerOf.get(svc)}" and "${plugin.id}"`,
				);
			}
			providerOf.set(svc, plugin.id);
		}
	}

	const byId = new Map(plugins.map((p) => [p.id, p]));
	const state = new Map<string, "visiting" | "visited">();
	const sorted: PluginDef[] = [];

	const visit = (plugin: PluginDef, stack: string[]) => {
		const cur = state.get(plugin.id);
		if (cur === "visited") return;
		if (cur === "visiting") {
			const cycle = [...stack.slice(stack.indexOf(plugin.id)), plugin.id].join(" -> ");
			throw new Error(`Circular plugin dependency detected: ${cycle}`);
		}
		state.set(plugin.id, "visiting");
		for (const req of plugin.requires ?? []) {
			if (preProvided.has(req)) continue;
			const providerId = providerOf.get(req);
			if (!providerId) {
				throw missingServiceError(req, { pluginId: plugin.id });
			}
			if (providerId !== plugin.id) {
				visit(byId.get(providerId)!, [...stack, plugin.id]);
			}
		}
		state.set(plugin.id, "visited");
		sorted.push(plugin);
	};

	for (const plugin of plugins) {
		visit(plugin, []);
	}
	return sorted;
}

interface ScopeNode {
	readonly scopeId: string;
	readonly parent: ScopeNode | null;
	readonly children: Set<ScopeNode>;
	readonly services: Map<string, unknown>;
	readonly cleanups: CleanupFn[];
	disposed: boolean;
}

/**
 * 极简微内核（参考 DSH Cordis 思想，零外部依赖）：
 * - 服务容器（provide / get / fork 局部覆盖）
 * - 树形作用域清理（fork / effect，父级卸载级联逆序回收子作用域）
 * - 强类型事件（on / emit 广播、bail 短路拦截、waterfall 管线变换）
 * - 响应式依赖注入（inject，服务就绪自动挂载、替换/撤下自动重建）
 * - 声明式 Profile（insert / replace / disable + dump 自省）
 */
export class PluginHost {
	private readonly rootScope: ScopeNode = {
		scopeId: "root",
		parent: null,
		children: new Set(),
		services: new Map(),
		cleanups: [],
		disposed: false,
	};
	private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
	private readonly bailListeners = new Map<string, Set<(payload: unknown) => unknown>>();
	private readonly waterfallListeners = new Map<string, Set<(value: unknown) => unknown>>();
	private readonly rows: readonly ProfileRowDump[];
	private readonly activePlugins: readonly PluginDef[];
	private scopeSeq = 0;
	private started = false;

	constructor(base: readonly PluginDef[], patches: readonly ProfilePatch[] = []) {
		const resolved = resolveProfile(base, patches);
		this.rows = resolved.rows;
		this.activePlugins = resolved.active;
	}

	/** 启动前可预注入宿主侧已有服务（如测试用假 transport）。 */
	preProvide<K extends ServiceKey>(key: K, service: ServiceMap[K]): this {
		if (this.started) {
			throw new Error(`Cannot preProvide("${key}") after PluginHost has started`);
		}
		this.rootScope.services.set(key, service);
		return this;
	}

	async start(): Promise<void> {
		if (this.rootScope.disposed) throw new Error("Cannot start a disposed PluginHost");
		if (this.started) return;

		const ordered = sortPlugins(this.activePlugins, new Set(this.rootScope.services.keys()));
		this.started = true;

		try {
			for (const plugin of ordered) {
				const ctx = this.createContext(plugin.id, this.rootScope);
				await plugin.apply(ctx);
				for (const svc of plugin.provides ?? []) {
					if (!this.rootScope.services.has(svc)) {
						throw new MissingServiceError(svc, {
							pluginId: plugin.id,
							reason: "was declared in provides but never ctx.provide()'d",
						});
					}
				}
			}
		} catch (error) {
			// 启动中途失败必须自动回滚已注册的 effect，不留半成品资源。
			await this.dispose();
			throw error;
		}
	}

	fork(scopeId?: string, pluginId = "host"): PluginContext {
		return this.createChildContext(this.rootScope, pluginId, scopeId);
	}

	get<K extends ServiceKey>(key: K): ServiceMap[K] {
		return this.getInScope(this.rootScope, key);
	}

	tryGet<K extends ServiceKey>(key: K): ServiceMap[K] | undefined {
		return this.tryGetInScope(this.rootScope, key);
	}

	has(key: ServiceKey): boolean {
		return this.hasInScope(this.rootScope, key);
	}

	emit<E extends keyof CoreEventMap & string>(event: E, payload: CoreEventMap[E]): void {
		const set = this.listeners.get(event);
		if (!set) return;
		for (const fn of [...set]) {
			fn(payload);
		}
	}

	async bail<E extends keyof BailEventMap & string>(
		event: E,
		payload: BailEventMap[E][0],
	): Promise<BailEventMap[E][1] | undefined> {
		const set = this.bailListeners.get(event);
		if (!set) return undefined;
		for (const fn of [...set]) {
			const res = await fn(payload);
			if (res !== undefined) {
				return res as BailEventMap[E][1];
			}
		}
		return undefined;
	}

	async waterfall<E extends keyof WaterfallEventMap & string>(
		event: E,
		initial: WaterfallEventMap[E],
	): Promise<WaterfallEventMap[E]> {
		const set = this.waterfallListeners.get(event);
		if (!set) return initial;
		let current = initial;
		for (const fn of [...set]) {
			current = (await fn(current)) as WaterfallEventMap[E];
		}
		return current;
	}

	dump(): HostDump {
		return {
			plugins: this.rows,
			services: [...this.rootScope.services.keys()].sort(),
		};
	}

	async dispose(): Promise<void> {
		await this.disposeScope(this.rootScope);
		this.listeners.clear();
		this.bailListeners.clear();
		this.waterfallListeners.clear();
	}

	private getInScope<K extends ServiceKey>(scope: ScopeNode, key: K): ServiceMap[K] {
		for (let cur: ScopeNode | null = scope; cur; cur = cur.parent) {
			if (cur.services.has(key)) {
				return cur.services.get(key) as ServiceMap[K];
			}
		}
		throw missingServiceError(key, { scopeId: scope.scopeId });
	}

	private tryGetInScope<K extends ServiceKey>(scope: ScopeNode, key: K): ServiceMap[K] | undefined {
		for (let cur: ScopeNode | null = scope; cur; cur = cur.parent) {
			if (cur.services.has(key)) {
				return cur.services.get(key) as ServiceMap[K];
			}
		}
		return undefined;
	}

	private hasInScope(scope: ScopeNode, key: ServiceKey): boolean {
		for (let cur: ScopeNode | null = scope; cur; cur = cur.parent) {
			if (cur.services.has(key)) return true;
		}
		return false;
	}

	private async disposeScope(scope: ScopeNode): Promise<void> {
		if (scope.disposed) return;
		scope.disposed = true;
		scope.parent?.children.delete(scope);

		const errors: unknown[] = [];
		const children = [...scope.children];
		for (let i = children.length - 1; i >= 0; i--) {
			try {
				await this.disposeScope(children[i]!);
			} catch (error) {
				errors.push(error);
			}
		}

		for (let i = scope.cleanups.length - 1; i >= 0; i--) {
			try {
				await scope.cleanups[i]!();
			} catch (error) {
				errors.push(error);
			}
		}
		scope.cleanups.length = 0;
		scope.services.clear();

		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) {
			throw new AggregateError(errors, `Scope "${scope.scopeId}" dispose encountered ${errors.length} errors`);
		}
	}

	private createChildContext(parent: ScopeNode, pluginId: string, scopeId?: string): PluginContext {
		if (parent.disposed) {
			throw new Error(`Cannot fork from disposed scope "${parent.scopeId}"`);
		}
		const child: ScopeNode = {
			scopeId: scopeId ?? `${parent.scopeId}:fork-${++this.scopeSeq}`,
			parent,
			children: new Set(),
			services: new Map(),
			cleanups: [],
			disposed: false,
		};
		parent.children.add(child);
		return this.createContext(pluginId, child);
	}

	private addScopedListener<T>(scope: ScopeNode, map: Map<string, Set<T>>, event: string, handler: T): () => void {
		if (scope.disposed) return () => {};
		let set = map.get(event);
		if (!set) {
			set = new Set();
			map.set(event, set);
		}
		set.add(handler);
		const remove = () => {
			set?.delete(handler);
		};
		scope.cleanups.push(remove);
		return remove;
	}

	private createContext(pluginId: string, scope: ScopeNode): PluginContext {
		return {
			pluginId,
			scopeId: scope.scopeId,
			get disposed() {
				return scope.disposed;
			},
			provide: (key, service) => {
				if (scope.disposed) {
					throw new Error(`Cannot provide("${key}") on disposed scope "${scope.scopeId}"`);
				}
				if (scope.services.has(key)) {
					throw new Error(
						`Service "${key}" is already provided in scope "${scope.scopeId}" (attempted by "${pluginId}")`,
					);
				}
				scope.services.set(key, service);
				scope.cleanups.push(() => {
					if (scope.services.get(key) === service) {
						scope.services.delete(key);
						this.emit("service:disposed", { key, scopeId: scope.scopeId });
					}
				});
				this.emit("service:provided", { key, scopeId: scope.scopeId });
			},
			get: (key) => this.getInScope(scope, key),
			tryGet: (key) => this.tryGetInScope(scope, key),
			has: (key) => this.hasInScope(scope, key),
			effect: (cleanup) => {
				if (scope.disposed) {
					void cleanup();
					return;
				}
				scope.cleanups.push(cleanup);
			},
			fork: (scopeId) => this.createChildContext(scope, pluginId, scopeId),
			dispose: () => this.disposeScope(scope),
			inject: (deps, apply) => {
				if (scope.disposed) return () => {};
				const depSet = new Set<string>(deps);
				let activeChild: ScopeNode | null = null;
				let activeRefs: unknown[] | null = null;
				let stopped = false;
				let queue: Promise<void> = Promise.resolve();

				const reconcile = () => {
					queue = queue
						.catch(() => {})
						.then(async () => {
							if (stopped || scope.disposed) return;
							const ready = deps.every((k) => this.hasInScope(scope, k));
							if (!ready) {
								if (activeChild) {
									const prev = activeChild;
									activeChild = null;
									activeRefs = null;
									await this.disposeScope(prev);
								}
								return;
							}
							const nextRefs = deps.map((k) => this.tryGetInScope(scope, k));
							if (
								activeChild &&
								activeRefs &&
								nextRefs.length === activeRefs.length &&
								nextRefs.every((ref, i) => ref === activeRefs![i])
							) {
								return;
							}
							if (activeChild) {
								const prev = activeChild;
								activeChild = null;
								activeRefs = null;
								await this.disposeScope(prev);
							}
							if (stopped || scope.disposed) return;
							const childNode: ScopeNode = {
								scopeId: `${scope.scopeId}:inject-${++this.scopeSeq}`,
								parent: scope,
								children: new Set(),
								services: new Map(),
								cleanups: [],
								disposed: false,
							};
							scope.children.add(childNode);
							activeChild = childNode;
							activeRefs = nextRefs;
							try {
								await apply(this.createContext(pluginId, childNode));
							} catch (error) {
								await this.disposeScope(childNode).catch(() => {});
								if (activeChild === childNode) {
									activeChild = null;
									activeRefs = null;
								}
								throw error;
							}
						});
				};

				const unsubProvided = this.addScopedListener(scope, this.listeners, "service:provided", (payload) => {
					const { key } = payload as CoreEventMap["service:provided"];
					if (depSet.has(key)) reconcile();
				});
				const unsubDisposed = this.addScopedListener(scope, this.listeners, "service:disposed", (payload) => {
					const { key } = payload as CoreEventMap["service:disposed"];
					if (depSet.has(key)) reconcile();
				});

				const stop = async () => {
					if (stopped) return;
					stopped = true;
					unsubProvided();
					unsubDisposed();
					if (activeChild) {
						const prev = activeChild;
						activeChild = null;
						activeRefs = null;
						await this.disposeScope(prev);
					}
				};
				scope.cleanups.push(stop);
				reconcile();
				return () => {
					void stop();
				};
			},
			on: (event, handler) => this.addScopedListener(scope, this.listeners, event, handler as (p: unknown) => void),
			emit: (event, payload) => this.emit(event, payload),
			onBail: (event, handler) =>
				this.addScopedListener(scope, this.bailListeners, event, handler as (p: unknown) => unknown),
			bail: (event, payload) => this.bail(event, payload),
			onWaterfall: (event, handler) =>
				this.addScopedListener(scope, this.waterfallListeners, event, handler as (v: unknown) => unknown),
			waterfall: (event, initial) => this.waterfall(event, initial),
		};
	}
}
