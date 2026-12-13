/**
 * 引擎侧出帧扇出叶子（通用引擎的 import 口）：实体与闸都在内核
 * （`server/core/runtime/domains/snapshots/channel.ts`），这里只转手——
 * 两个引擎（通用 / pi）因此共用**同一个** `SnapshotSinkSet` 与同一份基线口径。
 *
 * 叶子自身不做任何判定：不发 / 发全量 / 发增量全由闸判。
 */
export { buildSnapshotProduct, SnapshotSinkSet, type SnapshotSink } from "./snapshot-channel.js";
