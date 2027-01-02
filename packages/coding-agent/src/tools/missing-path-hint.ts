import * as fs from "node:fs";
import * as path from "node:path";
import { READ_SELECTOR_GRAMMAR, looksLikeSelectorTail } from "./read-selector";

/** How a directory is named in a hint: relative to `cwd` when inside it, else absolute, with POSIX separators. */
function displayPath(absolutePath: string, cwd: string): string {
	const relative = path.relative(path.resolve(cwd), absolutePath);
	const withinCwd = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
	return (withinCwd ? relative || "." : absolutePath).replace(/\\/g, "/");
}

/**
 * What is there instead of the missing `absolutePath`: a differently-cased sibling, else the entries of the nearest
 * directory that exists. `undefined` for a URL or when that directory cannot be listed.
 */
export async function nearestExistingDirectoryHint(absolutePath: string, cwd: string): Promise<string | undefined> {
	if (absolutePath.includes("://")) return undefined;
	let existing = absolutePath;
	const walked: string[] = [];
	while (existing !== path.dirname(existing)) {
		try {
			if ((await fs.promises.stat(existing)).isDirectory()) break;
		} catch {}
		walked.unshift(path.basename(existing));
		existing = path.dirname(existing);
	}
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(existing, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const where = displayPath(existing, cwd) || ".";
	const twin = entries.find(entry => entry.name.toLowerCase() === walked[0]?.toLowerCase());
	if (twin) return `Did you mean \`${path.join(where, twin.name)}\`? Names are case-sensitive.`;
	const names = entries
		.map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
		.sort()
		.slice(0, 12);
	const more = entries.length - names.length;
	return `\`${where}\` exists and holds: ${names.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

/**
 * A missing file, quoted as the caller passed it. The selector grammar is named only when the argument carried a
 * selector (a peeled selector, or a selector-like tail such as an incomplete `:50+` or a line:column `:62:105`).
 * An argument with no selector gets no grammar: it is told the path does not exist and, through `whatExists`, what is
 * there instead.
 */
export function missingReadPathError(requestedPath: string, resolvedPath: string, whatExists?: string): string {
	const quoted = `Path '${requestedPath}' not found`;
	if (resolvedPath !== requestedPath) {
		const peeled = `${quoted}. '${resolvedPath}' was read after peeling a trailing selector; ${READ_SELECTOR_GRAMMAR}.`;
		return whatExists ? `${peeled} ${whatExists}` : peeled;
	}
	if (looksLikeSelectorTail(requestedPath)) return `${quoted}. ${READ_SELECTOR_GRAMMAR}.`;
	return `${quoted}: it does not exist. ${whatExists ?? "Check the spelling, or read its parent directory to list what is there."}`;
}
