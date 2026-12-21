import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { formatPathRelativeToCwd } from "../path-utils";
import { ToolError } from "../tool-errors";

/**
 * Refuse a plain host path that exists only under a different letter case, naming the spelling on disk.
 * Globs, `;` lists, URLs and selectors are left to the engine that resolves them.
 * @throws {ToolError} a segment matches a directory entry only when case is ignored.
 */
export async function assertExactCasePath(rawPath: string | undefined, cwd: string): Promise<void> {
	if (!rawPath || /[;*?[\]{}:]/.test(rawPath)) return;
	const requested = path.resolve(cwd, rawPath);
	const root = path.parse(requested).root;
	let actual = root;
	let mismatched = false;
	for (const segment of requested.slice(root.length).split(path.sep)) {
		const entries = await readdir(actual).catch(() => []);
		const name =
			entries.find(entry => entry === segment) ??
			entries.find(entry => entry.toLowerCase() === segment.toLowerCase());
		if (!name) break;
		mismatched ||= name !== segment;
		actual = path.join(actual, name);
	}
	if (mismatched)
		throw new ToolError(
			`Path not found with exact case: ${rawPath}. Did you mean \`${formatPathRelativeToCwd(actual, cwd)}\`? Names are case-sensitive.`,
		);
}
