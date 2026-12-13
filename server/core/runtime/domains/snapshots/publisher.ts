/**
 * 出帧生产者：**rev、合并节流、「这一轮要不要拼一份内容」**。
 *
 * 「发不发 / 全量还是增量」不在这里——那是出帧闸（`channel.ts`）的事，每个 sink 一份基线。
 * 本类只负责：给每份内容一个 `rev`；把高频 `request()` 合并成一次定时请求；把内容交给宿主。
 *
 * 为什么要下沉：闸长在引擎里时基线只能是「每客户端一份」（引擎不知道这个客户端开了几个 tab），
 * 共用基线 → 落后的一方必然 `baseRev` 失配 → 连发全量；而且引擎手里没有「这一帧到底送出去没有」
 * 的回执（`TransportPort.send` 的返回值），背压丢帧会被误记成已送达。
 */
import type { TransportPort, ClockPort } from "../../contracts/ports.js";
import type { SnapshotDeliveryOptions, SnapshotProduct } from "../../contracts/snapshot-view.js";
import type { ConversationId } from "../../contracts/ids.js";
import { fullSnapshotFrame } from "./channel.js";
import { SNAPSHOT_INTERVAL_MS } from "./snapshot-plan.js";

export interface SnapshotProductFrame {
	conversationId: ConversationId;
	rev: number;
}

/** 内容拼装口：由宿主注入（不认识对话实体，也不决定帧种类）。 */
export interface SnapshotProductBuilder {
	product(frame: SnapshotProductFrame): SnapshotProduct;
}

export interface SnapshotPublisherOptions {
	transport: TransportPort;
	clock: ClockPort;
	build: SnapshotProductBuilder;
	/** 合并间隔（毫秒）：`request()` 排一帧的等待时间。缺省 `SNAPSHOT_INTERVAL_MS`。 */
	frameMs?: number;
}

export interface SnapshotEmitOptions {
	/** 别信基线：改过已入列消息（增量协议装不下）/ 客户端明确表示自己没有状态。 */
	forceFull?: boolean;
	/** 客户端自报的 rev（`get_state{rev}`），交给闸按本 sink 的基线与前缀判。 */
	since?: number;
	/** 只给这一条连接出帧（`get_state` 是 per-connection 的）；缺省 = 扇出给这个客户端的所有 sink。 */
	sink?: SnapshotDeliveryOptions["sink"];
}

/** `flush()` 的结果：`null` = 已 dispose / 通道已关，未产出内容。 */
export interface SnapshotPublishResult {
	rev: number;
}

/**
 * 出帧生产者。只认 rev 与对话 id 字符串，不认识对话实体，也不拼 `UiState`（拼装由注入的 `build` 负责）。
 */
export class SnapshotPublisher {
	private readonly transport: TransportPort;
	private readonly clock: ClockPort;
	private readonly build: SnapshotProductBuilder;
	private readonly frameMs: number;
	private targetId: ConversationId = "";
	/**
	 * 出帧序号（老实现 `ClientSession.snapRev`）：**每次尝试**都推进，跳过也照推。
	 *
	 * 为什么不能等于「已发出的帧数」：`rev` 是客户端报回来对账的那份身份，跳过的尝试也消耗了
	 * 一次「内容版本」；若只在真出帧时推进，客户端一旦拿不到新内容，`rev` 就会与
	 * 「这一段内容的版本」脱钩，`get_state{rev}` 的「对不上就补全量」永远判不出来。
	 */
	private revSeq = 0;
	private lastRev = 0;
	private cancelTimer: (() => void) | null = null;
	private disposed = false;

	constructor(options: SnapshotPublisherOptions) {
		this.transport = options.transport;
		this.clock = options.clock;
		this.build = options.build;
		this.frameMs = options.frameMs ?? SNAPSHOT_INTERVAL_MS;
	}

	/** 已经产出的 rev（从未出帧为 0）。 */
	get rev(): number {
		return this.lastRev;
	}

	get conversationId(): ConversationId {
		return this.targetId;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	/** 换出帧目标：下一次出帧必为全量（闸的 `sameConversation` 判据）。 */
	switchConversation(id: ConversationId): void {
		// 换对话本身就是一次内容变更：消耗一个版本号（老实现 `++snapRev` 也是逐次推进的），
		// 客户端手里那个旧 rev 从此对不上——`get_state{rev}` 才会被正确地判成「该补全量」。
		if (id !== this.targetId) this.revSeq += 1;
		this.targetId = id;
	}

	/** 有变化但不必立刻出帧：排一次合并出帧（已有排队的帧就复用，不叠加）。 */
	request(): boolean {
		if (this.disposed || this.cancelTimer) return false;
		this.cancelTimer = this.clock.after(this.frameMs, () => {
			this.cancelTimer = null;
			this.emit({});
		});
		return true;
	}

	/** 立刻出帧（先取消排队的合并帧）。返回 null 表示已 dispose / 通道已关。 */
	flush(options: SnapshotEmitOptions = {}): SnapshotPublishResult | null {
		this.cancelPending();
		return this.emit(options);
	}

	/** 强制全量出帧（忽略间隔与内容是否变化）。 */
	forceFull(): SnapshotPublishResult | null {
		return this.flush({ forceFull: true });
	}

	/** 释放：取消排队的帧、清空基线，之后一律不再发帧。 */
	dispose(): void {
		this.cancelPending();
		this.disposed = true;
		this.targetId = "";
		this.lastRev = 0;
		this.revSeq = 0;
	}

	private emit(options: SnapshotEmitOptions): SnapshotPublishResult | null {
		if (this.disposed || this.transport.isClosed()) return null;
		const rev = ++this.revSeq;
		this.lastRev = rev;
		// 内容只拼一次（拼装 + 内容键都在生产者这边做一次），之后每个 sink 只做「发不发」。
		const product = this.build.product({ conversationId: this.targetId, rev });
		const delivery: SnapshotDeliveryOptions = {
			...(options.forceFull === true ? { force: true } : {}),
			...(options.since !== undefined ? { since: options.since } : {}),
			...(options.sink !== undefined ? { sink: options.sink } : {}),
		};
		if (this.transport.publishSnapshot) this.transport.publishSnapshot(product, delivery);
		// 没有出帧闸的宿主（嵌入式 / 测试替身）：退化为整包，与改造前同口径。
		else this.transport.send(fullSnapshotFrame(product));
		return { rev };
	}

	private cancelPending(): void {
		if (!this.cancelTimer) return;
		const cancel = this.cancelTimer;
		this.cancelTimer = null;
		cancel();
	}
}
