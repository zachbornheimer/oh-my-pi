import { type } from "@oh-my-pi/omptype";
import { ToolError } from "../tool-errors";
import { hasGlobPathChars, isBareGlobArgument } from "../path-utils";
import type { GrepToolInput } from "../grep";
import type { GlobToolInput } from "../glob";

export const findSchema = type({
	"query?": "string",
	"grep_keywords?": "string[]",
	"pattern?": "string",
	"glob?": "string",
	"path?": "string",
	"case?": "boolean",
	"gitignore?": "boolean",
	"hidden?": "boolean",
	"limit?": "1 <= number.integer <= 200",
	"skip?": type("number").or("null"),
});
export type FindToolInput = typeof findSchema.infer;
export type FindMode = "semantic" | "content" | "names";
const MODE_ARGUMENTS: Record<FindMode, Partial<Record<keyof FindToolInput, true>>> = {
	semantic: { query: true, grep_keywords: true, path: true },
	content: { pattern: true, glob: true, path: true, case: true, gitignore: true, skip: true },
	names: { glob: true, path: true, hidden: true, gitignore: true, limit: true },
};
const MODE_PURPOSE: Record<FindMode, string> = {
	semantic: "`query` (+ `grep_keywords`, `path`): judged search by description; can miss, takes seconds",
	content: "`pattern` (+ `glob`, `path`, `case`, `gitignore`, `skip`): exact regex over file contents",
	names: "`glob` or `path` alone (+ `hidden`, `gitignore`, `limit`): exact file and directory names, also lists a directory",
};
const present = (value: unknown): boolean =>
	value !== undefined && value !== null && (typeof value !== "string" || value.trim() !== "");
function isDefaultValued(key: keyof FindToolInput, value: unknown): boolean {
	if (!present(value) && typeof value !== "string") return true;
	if (key === "case" || key === "gitignore") return value === true;
	if (key === "hidden") return value === false;
	if (key === "skip") return value === 0;
	if (key === "grep_keywords") return Array.isArray(value) && value.length === 0;
	return false;
}
/** Exact content search takes precedence over a simultaneous judged description. */
export function inferFindMode(params: FindToolInput): FindMode {
	if (present(params.pattern)) return "content";
	if (present(params.query)) return "semantic";
	return present(params.glob) || present(params.path) ? "names" : "semantic";
}
export function resolveFindCall(params: FindToolInput): { mode: FindMode; notes: string[] } {
	const mode = inferFindMode(params);
	if (mode === "semantic" && !present(params.query))
		throw new ToolError(
			"`find` needs a `query`, `pattern`, `glob` or `path`. " + Object.values(MODE_PURPOSE).join("\n"),
		);
	const notes: string[] = [];
	for (const key of Object.keys(params) as Array<keyof FindToolInput>) {
		if (key in MODE_ARGUMENTS[mode] || isDefaultValued(key, params[key])) continue;
		notes.push(
			key === "query"
				? "`query` was not used: a `pattern` was given, and the exact content search answers completely where the judged `query` search can miss. Drop `pattern` to search by description instead."
				: `\`${key}\` does not apply to ${mode} mode and was not used (${MODE_PURPOSE[mode]}).`,
		);
	}
	return { mode, notes };
}
/** Cross product of explicit roots and filename patterns; exclusions retain their scope. */
export function scopeWithGlob(path: string | undefined, glob: string | undefined): string | undefined {
	if (!present(glob)) return path;
	const globs = glob!
		.split(";")
		.map(entry => entry.trim())
		.filter(Boolean);
	if (!present(path)) return globs.join(";");
	const joined: string[] = [];
	for (const root of path!
		.split(";")
		.map(entry => entry.trim())
		.filter(Boolean)) {
		if (root.startsWith("!")) {
			joined.push(root);
			continue;
		}
		if (hasGlobPathChars(root))
			throw new ToolError(
				`\`path\` "${root}" already contains a glob, so \`glob\` cannot also be applied to it. Put the whole pattern in \`glob\`, or make \`path\` a plain directory.`,
			);
		for (const pattern of globs) joined.push(`${root.replace(/\/+$/, "")}/${pattern}`);
	}
	return joined.join(";");
}
function only<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
	return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}
export function contentParams(params: FindToolInput): GrepToolInput {
	return {
		pattern: params.pattern ?? "",
		...only("path", scopeWithGlob(params.path, params.glob)),
		// The tool owns this `glob` argument, so its own spelling answers for
		// depth: `*.ts` matches below the root, `src/*.ts` does not. The rule
		// itself stays with the search-path resolver, which reads the flag.
		...(isBareGlobArgument(params.glob) ? { globAnyDepth: true } : {}),
		...only("case", params.case),
		...only("gitignore", params.gitignore),
		...only("skip", params.skip),
	};
}
export function nameParams(params: FindToolInput): GlobToolInput {
	return {
		...only("path", scopeWithGlob(params.path, params.glob)),
		...only("hidden", params.hidden),
		...only("gitignore", params.gitignore),
		...only("limit", params.limit),
	};
}
