/** 引擎清单：只是清单，没有注册时机、没有生命周期。重复 id 启动即抛。 */
import type { ConversationSink, ConversationSource, EngineAdapter, EngineCatalog } from "../ports.js";
import type { EngineCapability, EngineId } from "../types.js";

export function createEngineCatalog(adapters: readonly EngineAdapter[] = []): EngineCatalog {
	const byId = new Map<EngineId, EngineAdapter>();
	for (const adapter of adapters) {
		assertAdapterShape(adapter);
		if (byId.has(adapter.id)) throw new Error(`duplicate engine id: ${adapter.id}`);
		byId.set(adapter.id, adapter);
	}
	return {
		list() {
			return [...byId.values()];
		},
		get(id) {
			return byId.get(id);
		},
		source(id) {
			return byId.get(id)?.source;
		},
		sink(id): ConversationSink | undefined {
			return byId.get(id)?.sink;
		},
		capabilities(): EngineCapability[] {
			return [...byId.values()].map((adapter) => ({
				id: adapter.id,
				native: adapter.sink?.capabilities.native === true,
				blocks: adapter.sink?.capabilities.blocks ?? {},
			}));
		},
	};
}

/** 适配器契约的形状检查（测试与宿主自带适配器时都要过这一关）。 */
export function assertAdapterShape(adapter: EngineAdapter): {
	source: ConversationSource | undefined;
	sink: ConversationSink | undefined;
} {
	if (!adapter.id.trim()) throw new Error("adapter.id must be non-empty");
	if (adapter.sink) {
		const caps = adapter.sink.capabilities;
		if (typeof caps.native !== "boolean") throw new Error(`${adapter.id}: sink.capabilities.native must be boolean`);
	}
	if (!adapter.source && !adapter.sink) throw new Error(`engine ${adapter.id} has neither source nor sink`);
	return { source: adapter.source, sink: adapter.sink };
}
