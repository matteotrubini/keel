/**
 * 宿主侧出帧入口：把引擎产出的**内容**交给这个客户端的 socket 集合，判定归闸。
 *
 * 为什么单独一层：基线必须**每 sink 一份**（`SnapshotSinkSet` 内部按 sink 记），而
 * `CoreEngine` 只该知道「出一份内容」这件事，不该再持一张「谁的基线在哪」的表——
 * 那是第二份判据的开始（#965 的病理）。
 *
 * 生命周期：一个 `SnapshotHost` 跟着**一个客户端运行时**走，运行时 dispose 就一起没了
 * （不能挂到模块级：同一个 `send` 在引擎热切换时会被复用）。
 */
import type { ServerMessage } from "../protocol.js";
import type { SnapshotDeliveryOptions } from "../contracts/snapshot-view.js";
import { SnapshotSinkSet, type SnapshotProduct } from "../domains/snapshots/index.js";

/** 一条连接的帧出口；返回 `false` = 这一帧没送出去（背压 / 视图过滤）。 */
export type FrameSender = (msg: ServerMessage) => void | boolean;

export class SnapshotHost {
	private readonly sets = new Map<string, SnapshotSinkSet>();

	constructor(
		/** 该客户端此刻活着的 socket（引擎的现账，不另存一份）。 */
		private readonly socketsOf: (clientId: string) => Iterable<FrameSender>,
		/** 共享会话的观众：也是 sink，各自一份基线。 */
		private readonly forwardShared: (
			clientId: string,
			product: SnapshotProduct,
			options: { force?: boolean },
		) => void = () => {},
	) {}

	/** 出一份内容：`options.sink` 有值 = 只答那一条连接（`get_state` 是 per-connection 的）。 */
	publish = (clientId: string, product: SnapshotProduct, options: SnapshotDeliveryOptions = {}): void => {
		const sinks = this.setFor(clientId);
		if (options.sink !== undefined && sinks.pushTo(options.sink, product, options) !== null) return;
		sinks.push(product, { force: options.force });
		this.forwardShared(clientId, product, { force: options.force });
	};

	/** 这个客户端的运行时没了：基线随之作废。 */
	forget(clientId: string): void {
		this.sets.delete(clientId);
	}

	private setFor(clientId: string): SnapshotSinkSet {
		let set = this.sets.get(clientId);
		if (!set) {
			set = new SnapshotSinkSet(() => this.socketsOf(clientId));
			this.sets.set(clientId, set);
		}
		return set;
	}
}
