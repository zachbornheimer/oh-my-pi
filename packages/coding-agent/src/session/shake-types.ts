/**
 * Public shape of the `shake` operation, kept in a dependency-free leaf module
 * so slash-command registries and controllers can import `formatShakeSummary`
 * without pulling in the heavy `agent-session` module graph (which would form
 * an import cycle through the slash-command registry).
 *
 * Canonical definitions live in the unified compaction leaf
 * (`./compaction/types`); extension-facing shake options and their call
 * normalizer live in `./extension-shake`.
 */

export { formatShakeSummary, type ShakeMode, type ShakeResult } from "./compaction/types";
