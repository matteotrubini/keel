import type { ServerMessage } from "../protocol.js";
import type { SnapshotDeliveryOptions, SnapshotProduct } from "./snapshot-view.js";

export interface TransportPort {
	send(msg: ServerMessage): void;
	isClosed(): boolean;
	/**
	 * 出一份快照内容：**全量 / 增量的判定归宿主**（每个 sink 一份基线，`domains/snapshots/channel.ts`）。
	 *
	 * 没实现 = 宿主没有出帧闸（嵌入式 / 测试替身）：生产者退化为整包发送，语义与改造前一致。
	 */
	publishSnapshot?(product: SnapshotProduct, options?: SnapshotDeliveryOptions): void;
}

export interface ClockPort {
	now(): number;
	after(ms: number, fn: () => void): () => void;
}

export interface StatePort {
	read(key: string): unknown;
	write(key: string, value: unknown): void;
}
