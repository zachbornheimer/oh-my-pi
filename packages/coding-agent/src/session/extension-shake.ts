/**
 * Extension-facing options for the `shake` operation, kept in a dependency-free leaf module
 * so extension runners and controllers can normalize `ctx.shake` calls without pulling in the
 * heavy `agent-session` module graph.
 */

import type { ShakeConfig } from "@oh-my-pi/pi-agent-core/compaction";

/** Structurally identical to `AgentSession.shake`'s mode selector, so the two interchange. */
type ShakeMode = "elide" | "images" | "thinking";

/** Options for artifact-backed elision through the extension context. */
export interface ShakeOptions {
	/** Custom shake configuration (thresholds, protected tools, etc.). */
	config?: ShakeConfig;
	/** Elide only tool results (skip fenced/XML blocks in messages). */
	toolResultsOnly?: boolean;
	/** Require saving a recovery artifact before eliding; fails if persistence is unavailable. */
	requireArtifact?: boolean;
	/** Handler cancellation is composed with this signal before any history mutation. */
	signal?: AbortSignal;
}

/** Options for extension-invoked `ctx.shake`. */
export type ExtensionShakeOptions = ShakeOptions;

/** Normalize `(options?)` and `(mode, options?)` call forms for `ctx.shake`. */
export function normalizeExtensionShakeCall(
	modeOrOptions?: ShakeMode | ShakeOptions,
	options?: ShakeOptions,
): { mode: ShakeMode; options: ShakeOptions } {
	const mode: ShakeMode = typeof modeOrOptions === "string" ? modeOrOptions : "elide";
	const rawOptions: ShakeOptions = (typeof modeOrOptions === "string" ? options : modeOrOptions) ?? {};
	const requireArtifact = rawOptions.requireArtifact ?? (mode === "elide" ? true : undefined);
	return {
		mode,
		options: requireArtifact === undefined ? { ...rawOptions } : { ...rawOptions, requireArtifact },
	};
}
