/**
 * 单 sink 出帧闸：**一个 sink 只会收到它还不持有的内容**（issue #965）。
 *
 * 这里是「这一帧发不发 / 发全量还是发增量」的唯一判定处，两个引擎共用同一份：
 * - 通用引擎（dsh / claude / codex）经 `SnapshotSinkSet` 扇出到每个 sink；
 * - pi 引擎（内核 `CoreEngine`）的 `publishSnapshotTo()` 走同一份闸。
 *
 * 基线为什么必须**每 sink 一份**：`emit()` 是多 sink 扇出（多 tab、多设备、共享 viewer），
 * 各连接进度不同。共用一份会话级/客户端级基线时落后方必然 `baseRev` 失配 → 客户端 `get_state`
 * → 再发一次全量，同一份内容被连发多遍（首屏 4 帧 356KB 全量的来源）。
 *
 * 交付回执：`push()` 只在 `deliver()` 没有返回 `false` 时提交基线。被背压或视图切换丢掉的帧
 * 不会被误记成「已送达」，下一个 flush 会补一帧全量。
 *
 * 边界：本文件不产内容（内容由生产者给）、不读时钟（间隔合并归生产者）。
 */
import type { ServerMessage } from "../../protocol.js";
import type {
	SnapshotDeliveryOptions,
	SnapshotLight,
	SnapshotProduct,
	SnapshotSinkHandle,
} from "../../contracts/snapshot-view.js";
import { sameIdSequence, snapshotContentKey } from "./content-key.js";
import { planSnapshot } from "./snapshot-plan.js";

export { sameIdSequence, snapshotContentKey };
export type { SnapshotLight, SnapshotProduct };

/** `deliver` 的返回值：`false` = 这一帧被丢弃（背压 / 视图过滤），基线不提交。 */
export type SnapshotDeliver = (message: ServerMessage) => boolean | void;

export type SnapshotFrameKind = "skipped" | "delta" | "full" | "dropped";

interface SnapshotBaseline {
	conversationId: string;
	rev: number;
	contentKey: string;
	ids: readonly string[];
}

/** 全量帧：内容两半拼回一个 `UiState`。**帧形状只在这一处拼**。 */
export function fullSnapshotFrame(product: SnapshotProduct): ServerMessage {
	return { type: "snapshot", state: { ...product.light, messages: product.messages } };
}

function isPrefix(shorter: readonly string[], longer: readonly string[]): boolean {
	if (shorter.length > longer.length) return false;
	for (let i = 0; i < shorter.length; i++) if (shorter[i] !== longer[i]) return false;
	return true;
}

export class SnapshotChannel {
	private baseline: SnapshotBaseline | null = null;

	/** 这个 sink 当前持有的会话与 rev（诊断 / 单测用）。 */
	get current(): { conversationId: string; rev: number } | null {
		return this.baseline ? { conversationId: this.baseline.conversationId, rev: this.baseline.rev } : null;
	}

	/**
	 * 给这个 sink 出一帧。
	 *
	 * `since`：客户端声明「我手上是 rev=since 那份」。命中本 sink 基线且纯追加时回增量，
	 * 否则回全量——**不信任客户端的 `since`**（对不上就重发全量，永不乱发增量）。
	 * `force`：连「内容没变」也要回。两个来源——客户端明确表示自己没有状态；或者调用方改过
	 * 已入列消息（id 不变、正文变了：`appended` 装不下这种变化，只能整包重发，见 agent-rules 红线）。
	 */
	push(product: SnapshotProduct, deliver: SnapshotDeliver, options: SnapshotDeliveryOptions = {}): SnapshotFrameKind {
		const prev = this.baseline;
		const sameConversation = Boolean(prev && prev.conversationId === product.conversationId);
		const unchanged = Boolean(
			prev && sameConversation && prev.contentKey === product.contentKey && sameIdSequence(prev.ids, product.ids),
		);
		const sinceUsable = Boolean(
			prev &&
			sameConversation &&
			(options.since === undefined || options.since === prev.rev) &&
			isPrefix(prev.ids, product.ids),
		);
		// **决策表只有一份**（`snapshot-plan.ts` 的 `planSnapshot`）：只看内容，不看时间——
		// 节流/合并已经由生产者的调帧层做过，这里再判间隔等于替所有 sink 统一节奏。
		const plan = planSnapshot({
			lastRev: prev?.rev ?? 0,
			rev: product.rev,
			changed: !unchanged,
			sameConversation,
			forceFull: options.force === true || !sinceUsable,
		});
		if (plan.kind === "skip") return "skipped";

		const message: ServerMessage =
			plan.kind === "full"
				? fullSnapshotFrame(product)
				: {
						type: "snapshot_delta",
						conversationId: product.conversationId,
						rev: product.rev,
						baseRev: (prev as SnapshotBaseline).rev,
						appended: product.messages.slice((prev as SnapshotBaseline).ids.length),
						state: product.light,
					};

		const outcome = deliver(message);
		if (outcome === false) return "dropped";
		this.baseline = {
			conversationId: product.conversationId,
			rev: product.rev,
			contentKey: product.contentKey,
			ids: product.ids,
		};
		return plan.kind;
	}

	/** 丢掉基线（下次一定是全量）。客户端视图被外部重置时用。 */
	reset(): void {
		this.baseline = null;
	}
}

/** 一个 sink：一条 WS 连接、一个共享 viewer。 */
export type SnapshotSink = (message: ServerMessage) => void | boolean;

/**
 * 由「light 状态 + 消息」拼出一帧的输入。`conversationId` / `rev` 从 `light` 取，
 * 内容键只在这一处算——两个引擎各写一遍就又是两份口径。
 */
export function buildSnapshotProduct(light: SnapshotLight, messages: SnapshotProduct["messages"]): SnapshotProduct {
	return {
		conversationId: light.conversationId,
		rev: light.rev,
		contentKey: snapshotContentKey(light),
		light,
		messages,
		ids: messages.map((message) => message.id),
	};
}

/**
 * 一个服务实例的 sink 集合。**不是**单例：同一个 `send` 函数在引擎热切换时会被复用
 * （`server/index.ts` 先 `detach` 再给新引擎 `attach`），所以基线只许按服务实例持有——
 * 挂到模块级按 sink 索引的表上，新引擎第一帧会拿老引擎的 `baseRev` 发增量。
 *
 * `sinks` 传取 live 集合的回调，所以 attach / detach 不必通知这里：卸掉的 sink 只是从遍历里
 * 消失，WeakMap 里那条基线随对象一起回收。
 */
export class SnapshotSinkSet {
	private readonly channels = new WeakMap<SnapshotSink, SnapshotChannel>();

	constructor(private readonly sinks: () => Iterable<SnapshotSink>) {}

	/** 给每个 sink 各出一帧：发不发、全量还是增量，全由闸判。 */
	push(product: SnapshotProduct, options: { force?: boolean } = {}): void {
		// 扇出期间 sink 可能卸掉（老 `emit` 的约定），先取快照。
		// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: handlers may unsubscribe mid-emit
		for (const sink of [...this.sinks()]) {
			this.channelFor(sink).push(product, (message) => deliverTo(sink, message), options);
		}
	}

	/**
	 * 只给一个 sink 出帧：`get_state` 是 per-connection 的，按它自报的 `since` 判增量。
	 * 返回 `null` = 这个 sink 不归本服务（调用方自行退化）。
	 */
	pushTo(
		sink: SnapshotSinkHandle,
		product: SnapshotProduct,
		options: SnapshotDeliveryOptions = {},
	): SnapshotFrameKind | null {
		const channel = this.channels.get(sink as SnapshotSink);
		if (!channel) return null;
		return channel.push(product, (message) => deliverTo(sink as SnapshotSink, message), options);
	}

	private channelFor(sink: SnapshotSink): SnapshotChannel {
		let channel = this.channels.get(sink);
		if (!channel) {
			channel = new SnapshotChannel();
			this.channels.set(sink, channel);
		}
		return channel;
	}
}

/**
 * 一个 sink 抛错不该连坐其它 sink（老 `send()` 的 try/catch 语义）。
 * 抛错按「没送到」记账：闸不提交基线，下一帧自动补全量。
 */
function deliverTo(sink: SnapshotSink, message: ServerMessage): boolean {
	try {
		return sink(message) !== false;
	} catch {
		return false;
	}
}
