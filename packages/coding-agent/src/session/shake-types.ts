/**
 * Re-export of the shake types now owned by compaction.
 *
 * Upstream moved `ShakeMode`, `ShakeResult` and `formatShakeSummary` into
 * `session/compaction/types.ts` (and the extension shake options into
 * `session/extension-shake.ts`). This leaf stays so existing imports from
 * `session/shake-types` keep resolving.
 */
export { formatShakeSummary, type ShakeMode, type ShakeResult } from "./compaction";
