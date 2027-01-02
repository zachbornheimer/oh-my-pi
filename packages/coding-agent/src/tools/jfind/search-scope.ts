import * as os from "node:os";
import * as path from "node:path";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";

/**
 * A search rooted at the working directory or the home directory walks an
 * unscoped tree. Refuse it before any walk and name the scoped alternatives,
 * however the root is spelled (`"."`, an absolute path to cwd, `src/..`).
 *
 * Two spellings are deliberately left alone. A bare `/` is the workspace-root
 * alias the tools already resolve to cwd, and a leading glob (`*.ts`,
 * `**\/*.ts`) is a file filter over cwd, not a root. An omitted path is not
 * checked either: the tools default that to cwd themselves.
 */
export function assertScopedSearch(rawPaths: readonly string[], cwd: string): void {
	const home = path.resolve(os.homedir());
	const root = path.resolve(cwd);
	for (const raw of rawPaths) {
		const trimmed = raw.trim();
		// Only `~` and `~/…` expand. `~name` is a literal directory name.
		const expanded = trimmed === "~" || trimmed.startsWith("~/") ? path.join(home, trimmed.slice(2)) : trimmed;
		const base = expanded.split(/[*?{[]/, 1)[0];
		// A leading glob filters files under cwd; it does not name a root.
		if (base.length === 0) continue;
		if (base === "." || base === "./") {
			refuse(root);
			continue;
		}
		const resolved = path.resolve(path.isAbsolute(base) ? base : path.join(root, base.replace(/\/+$/, "")));
		// A bare `/` is the workspace-root alias, resolved to cwd downstream.
		if (/^\/+$/.test(trimmed)) continue;
		if (resolved === root || resolved === home) refuse(resolved);
	}
}

function refuse(root: string): never {
	throw new ToolError(
		`Search scope too broad: ${JSON.stringify(root)} walks an unscoped tree. Scope the search with \`fd\` or \`rg\` under a subdirectory (pass that directory as \`path\`, e.g. \`src\` or \`packages/name\`), not \`.\` or a home root.`,
	);
}

/**
 * Appended to a content-search timeout so the caller can resume instead of
 * retrying the same walk. `skip` pages files, not matches. Glob has no
 * `skip`, so it must not use this hint.
 */
export function resumableTimeoutHint(scope: string): string {
	return ` Resume by scoping narrower than ${JSON.stringify(scope)} and passing \`skip\` to page past the files already returned.`;
}
