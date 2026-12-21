/** `find`'s input contract: the mode a call selects, the arguments that mode ignores, and the `grep`/`glob` inputs of the exact modes. */
import { type } from "@oh-my-pi/omptype";
import type { GlobToolInput } from "../glob";
import type { GrepToolInput } from "../grep";
import { hasGlobPathChars } from "../path-utils";
import { ToolError } from "../tool-errors";
import { isSessionScope } from "./sessions";
import { MISSING_SEARCH_INPUT, MISSING_SESSION_QUERY } from "./usage";

/** Declared order is the order strict tool decoding emits arguments in; prompts name them in this order. */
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
export type FindMode = "sessions" | "semantic" | "content" | "names";
const MODE_ARGUMENTS: Record<FindMode, Partial<Record<keyof FindToolInput, true>>> = {
	sessions: { query: true, grep_keywords: true, path: true },
	semantic: { query: true, grep_keywords: true, path: true },
	content: { pattern: true, glob: true, path: true, case: true, gitignore: true, skip: true },
	names: { glob: true, path: true, hidden: true, gitignore: true, limit: true },
};

const hasText = (value: string | undefined): value is string => typeof value === "string" && value.trim() !== "";

/** An argument at the value its absence already means; models echo these without intending anything. */
function isNeutral(key: keyof FindToolInput, value: unknown): boolean {
	if (value === undefined || value === null) return true;
	if (key === "case" || key === "gitignore") return value === true;
	if (key === "hidden") return value === false;
	if (key === "skip") return value === 0;
	if (key === "grep_keywords") return Array.isArray(value) && value.length === 0;
	return false;
}

/** A `session://` scope wins outright; otherwise exact content search takes precedence over a simultaneous judged description. */
export function inferFindMode(params: FindToolInput): FindMode {
	if (isSessionScope(params.path)) return "sessions";
	if (hasText(params.pattern)) return "content";
	if (hasText(params.query)) return "semantic";
	return hasText(params.glob) || hasText(params.path) ? "names" : "semantic";
}

/**
 * The call's mode, and the arguments it gave that the mode does not take, in call order.
 * @throws {ToolError} a mode that needs `query` got none.
 */
export function resolveFindCall(params: FindToolInput): { mode: FindMode; ignoredKeys: Array<keyof FindToolInput> } {
	const mode = inferFindMode(params);
	if (mode === "sessions" && !hasText(params.query)) throw new ToolError(MISSING_SESSION_QUERY);
	if (mode === "semantic" && !hasText(params.query)) throw new ToolError(MISSING_SEARCH_INPUT);
	const ignoredKeys = (Object.keys(params) as Array<keyof FindToolInput>).filter(
		key => !(key in MODE_ARGUMENTS[mode]) && !isNeutral(key, params[key]),
	);
	return { mode, ignoredKeys };
}

const listEntries = (list: string): string[] =>
	list
		.split(";")
		.map(entry => entry.trim())
		.filter(Boolean);

/** Cross product of explicit roots and filename patterns; exclusions retain their scope. */
export function scopeWithGlob(path: string | undefined, glob: string | undefined): string | undefined {
	if (!hasText(glob)) return path;
	const globs = listEntries(glob);
	if (!hasText(path)) return globs.join(";");
	const joined: string[] = [];
	for (const root of listEntries(path)) {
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

export function contentParams(params: FindToolInput): GrepToolInput {
	const scope = scopeWithGlob(params.path, params.glob);
	return {
		pattern: params.pattern ?? "",
		...(scope === undefined ? {} : { path: scope }),
		...(params.case === undefined ? {} : { case: params.case }),
		...(params.gitignore === undefined ? {} : { gitignore: params.gitignore }),
		...(params.skip === undefined ? {} : { skip: params.skip }),
	};
}

export function nameParams(params: FindToolInput): GlobToolInput {
	const scope = scopeWithGlob(params.path, params.glob);
	return {
		...(scope === undefined ? {} : { path: scope }),
		...(params.hidden === undefined ? {} : { hidden: params.hidden }),
		...(params.gitignore === undefined ? {} : { gitignore: params.gitignore }),
		...(params.limit === undefined ? {} : { limit: params.limit }),
	};
}
