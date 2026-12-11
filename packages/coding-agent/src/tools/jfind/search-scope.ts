import * as os from "node:os";
import * as path from "node:path";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";

/**
 * A search rooted at the working directory, the home directory, or the
 * filesystem root walks an unscoped tree. Refuse it before any walk and name
 * the scoped alternatives. A pattern that already names a subdirectory
 * (`src/*.ts`) is scoped and passes. An omitted path is not checked: the tools
 * default that to cwd themselves.
 */
export function assertScopedSearch(rawPaths: readonly string[], cwd: string): void {
	const home = path.resolve(os.homedir());
	for (const raw of rawPaths) {
		const trimmed = raw.trim();
		// An omitted path defaults to cwd inside the tool; only an explicit "." is refused.
		if (trimmed === ".") refuse(cwd);
		const expanded = trimmed.startsWith("~") ? path.join(home, trimmed.slice(trimmed.startsWith("~/") ? 2 : 1)) : trimmed;
		const base = expanded.split(/[*?{[]/, 1)[0] ?? expanded;
		if (base.length === 0 || base === "." || base === "./") refuse(cwd);
		const resolved = path.resolve(path.isAbsolute(base) ? base : path.join(cwd, base.replace(/\/+$/, "")));
		if (resolved === home || resolved === path.parse(resolved).root) refuse(resolved);
	}
}

function refuse(root: string): never {
	throw new ToolError(
		`Search scope too broad: ${JSON.stringify(root)} walks an unscoped tree. Scope the search with \`fd\` or \`rg\` under a subdirectory (pass that directory as \`path\`, e.g. \`src\` or \`packages/name\`), not \`.\` or a home root.`,
	);
}

/** Appended to a timeout so the caller can resume instead of retrying the same walk. */
export function resumableTimeoutHint(scope: string): string {
	return ` Resume by scoping narrower than ${JSON.stringify(scope)} and passing \`skip\` past the matches already returned.`;
}
