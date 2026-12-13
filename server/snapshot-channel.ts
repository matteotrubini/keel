/**
 * 出帧闸的**文档入口**（`docs/agent-rules.md` 红线点名的那条路径）。
 *
 * 实体在 **`server/core/runtime/domains/snapshots/channel.ts`**：闸必须能被两个引擎共用，
 * 而 pi 引擎的宿主（`CoreEngine`）在内核里——闸留在 `server/` 就只能是「通用引擎专用」，
 * pi 那边必然再长出一份「客户端级基线 + 永远全量」的判定（#965 的病理）。
 *
 * 本文件只做转手：老的 import 路径（`server/snapshot-channel.js`）与协议单源 shim 同口径。
 */
export {
	buildSnapshotProduct,
	fullSnapshotFrame,
	sameIdSequence,
	SnapshotChannel,
	SnapshotSinkSet,
	snapshotContentKey,
	type SnapshotDeliver,
	type SnapshotFrameKind,
	type SnapshotSink,
} from "./core/runtime/domains/snapshots/channel.js";
export type {
	SnapshotDeliveryOptions,
	SnapshotLight,
	SnapshotProduct,
	SnapshotSinkHandle,
} from "./core/runtime/contracts/snapshot-view.js";
