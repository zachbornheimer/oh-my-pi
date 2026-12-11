/** The task that covers one stored path. `archive:index` is not a tool and is not on PATH. */
export const BACKFILL_COMMAND = "mise run archive:index:backfill";

function shellArg(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Names every uncovered path and the exact command that covers it. Empty when the window is covered. */
export function coverageNotice(paths: readonly string[]): string {
	if (!paths.length) return "";
	return [
		"Durable archive coverage is incomplete for this window. Rows below come from covered files only; uncovered files were left out, not reported as empty.",
		...paths.map(file => `${BACKFILL_COMMAND} ${shellArg(file)}`),
	].join("\n");
}
