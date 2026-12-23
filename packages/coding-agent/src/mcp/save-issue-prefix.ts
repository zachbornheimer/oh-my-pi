/**
 * A Linear `save_issue` result leads with `description`. A long description fills
 * the tool-result cap before `status`, so a successful state change looks like it
 * did not land. Prefix the written id and status so a capped reply still answers
 * "did the write land". Reads (`get_issue`) keep the server's field order.
 * The description itself is not dropped, and the write is unchanged.
 */
export function saveIssueWrittenStatePrefix(mcpToolName: string, text: string): string {
	if (mcpToolName !== "save_issue") return text;
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return text;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return text;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return text;
	const record = parsed as Record<string, unknown>;
	const id = record.id;
	const status = record.status;
	if (typeof id !== "string" || typeof status !== "string") return text;
	const rest = { ...record };
	delete rest.id;
	delete rest.status;
	return JSON.stringify({ id, status, ...rest });
}
