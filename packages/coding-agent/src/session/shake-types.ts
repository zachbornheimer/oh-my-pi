/**
 * Compatibility leaf for the shake types: the implementation now lives in
 * `./compaction/types` and `./extension-shake`. Existing consumers importing
 * this path keep resolving.
 */
export type { ShakeMode, ShakeResult } from "./compaction/types";
export { formatShakeSummary } from "./compaction/types";
export type { ExtensionShakeOptions, ShakeOptions } from "./extension-shake";
export { normalizeExtensionShakeCall } from "./extension-shake";
