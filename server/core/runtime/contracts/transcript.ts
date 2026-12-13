/**
 * 转录放置（一条对话的 `.jsonl` 落在哪）的**共享形状**。
 *
 * 形状住在 `contracts/`，因为 SDK 适配器要收它（adapters 不许依赖 domains）；
 * **判定**住在 `domains/sessions/placement.ts`（`transcriptPlacementOf`），只有一处。
 */
export type TranscriptPlacement = { kind: "memory" } | { kind: "dir"; dir?: string };
