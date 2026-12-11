/**
 * Text of the mid-session tool-roster notice. Pure so the notice the model sees
 * is the same string the tests assert, and so a removal is named explicitly.
 */
export function formatToolRosterNotice(added: readonly string[], removed: readonly string[]): string | undefined {
	if (added.length === 0 && removed.length === 0) return undefined;
	const parts = ["Tool availability changed."];
	if (added.length > 0) parts.push(`Now available: ${added.join(", ")}.`);
	if (removed.length > 0) parts.push(`No longer available: ${removed.join(", ")}.`);
	parts.push(
		"This lists only what changed; any tool not named here is unaffected. Call discover_tools for the full callable set.",
	);
	return parts.join(" ");
}
