/**
 * Provider tool-definition caps for spawned and woken agents.
 *
 * A parked agent that inherits the full mounted catalog fails the next request
 * with a provider 400 ("exceeds 512 tool definitions"). Spawn and wake both
 * pass the child's tool names through {@link capSubagentToolNames} before
 * `setActiveToolsByName`. The orchestrator's own catalog is not touched.
 *
 * A task declares a subset with `tools` (agent frontmatter or the spawn
 * parameter). That subset is kept, in order, and trimmed only when it itself
 * exceeds the cap. With no subset, the catalog is trimmed to the cap and
 * `tool_search` is kept so the remainder stays reachable.
 */

/** Lowest documented provider cap. Routes range 128–512; stay under the floor. */
export const PROVIDER_TOOL_CAP = 128;

/** Discovery tool that covers names the cap dropped. */
export const TOOL_DISCOVERY_NAME = "tool_search";

export interface CapSubagentTools {
	/** Enabled names, in presentation order. */
	readonly enabled: readonly string[];
	/** Declared subset (`tools`). Absent means the whole enabled catalog. */
	readonly declared?: readonly string[];
	/** Cap including the discovery tool. Defaults to {@link PROVIDER_TOOL_CAP}. */
	readonly cap?: number;
}

/**
 * Names to activate, never longer than `cap`.
 *
 * Declared names win, in their own order, intersected with what is enabled.
 * Everything else keeps enabled order. `tool_search` is reserved a slot when
 * the input does not already fit, so a dropped name stays discoverable.
 */
export function capSubagentToolNames(input: CapSubagentTools): string[] {
	const cap = input.cap ?? PROVIDER_TOOL_CAP;
	const enabled = new Set(input.enabled);
	const declared = input.declared?.filter(name => enabled.has(name));
	const source = declared ?? [...input.enabled];
	const unique = uniqueNames(source);
	if (unique.length <= cap) return unique;

	const kept = unique.filter(name => name !== TOOL_DISCOVERY_NAME);
	const room = Math.max(0, cap - 1);
	const selected = kept.slice(0, room);
	if (enabled.has(TOOL_DISCOVERY_NAME) || unique.includes(TOOL_DISCOVERY_NAME)) {
		selected.push(TOOL_DISCOVERY_NAME);
	}
	return selected.slice(0, cap);
}

function uniqueNames(names: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const name of names) {
		if (seen.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out;
}
