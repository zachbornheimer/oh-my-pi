/** Model-facing wording for `find`'s modes: what each one takes, and what to say about arguments a call's mode did not use. */
import type { FindMode, FindToolInput } from "./modes";

const MODE_PURPOSE: Record<FindMode, string> = {
	sessions:
		"`query` (+ `grep_keywords`) + `path` `session://`: a past session and its `omp --resume <id>`; a named time goes in the URL (`session://?since=yesterday`)",
	semantic: "`query` (+ `grep_keywords`, `path`): judged search by description; can miss, takes seconds",
	content: "`pattern` (+ `glob`, `path`, `case`, `gitignore`, `skip`): exact regex over file contents",
	names: "`glob` or `path` alone (+ `hidden`, `gitignore`, `limit`): exact file and directory names, also lists a directory",
};

export const MISSING_SESSION_QUERY =
	'`path` `session://` needs `query` describing the past session, written before `path`: {"query": "unifying memory and tooling, controlling deepseek", "path": "session://?since=yesterday"}.';

export const MISSING_SEARCH_INPUT = `\`find\` needs a \`query\`, \`pattern\`, \`glob\` or \`path\`. ${Object.values(MODE_PURPOSE).join("\n")}`;

/** One sentence per ignored argument, in the order the call gave them. */
export function explainIgnored(mode: FindMode, ignoredKeys: readonly (keyof FindToolInput)[]): string[] {
	return ignoredKeys.map(key =>
		key === "query" && mode === "content"
			? "`query` was not used: a `pattern` was given, and the exact content search answers completely where the judged `query` search can miss. Drop `pattern` to search by description instead."
			: `\`${key}\` does not apply to ${mode} mode and was not used (${MODE_PURPOSE[mode]}).`,
	);
}
