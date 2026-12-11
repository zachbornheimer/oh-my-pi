/**
 * Model-facing text of the mid-session tool-roster notice, kept as code so the
 * exact string the model reads is the string the tests assert. The
 * `<system-notice>` envelope matches the sibling notices (for example the
 * `xd://` mount notice): custom-message content reaches the model verbatim, and
 * session dumps key their framing off that prefix.
 */
export function formatToolRosterNotice(added: readonly string[], removed: readonly string[]): string | undefined {
	if (added.length === 0 && removed.length === 0) return undefined;
	const parts = ["Tool availability changed."];
	if (added.length > 0) parts.push(`Now available: ${added.join(", ")}.`);
	if (removed.length > 0) parts.push(`No longer available: ${removed.join(", ")}.`);
	parts.push(
		"This lists only what changed; any tool not named here is unaffected. Your current tool schema is authoritative for the full set; if discover_tools is available, it lists every callable tool.",
	);
	return `<system-notice>\n${parts.join(" ")}\n</system-notice>`;
}
