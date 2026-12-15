/**
 * A file glob spelled without a directory prefix matches at any depth, in the
 * find tool's content mode (ZYS-14455).
 *
 * The content mode is `grep`: the find tool folds its `path` and `glob`
 * arguments into one scope entry (`<root>/*.ts`) and hands it to the search
 * engine, which walks recursively exactly when that entry's glob is bare
 * (`recursive: scope.bareGlob` in tools/grep.ts). Reading the prefix off the
 * entry as typed made a bare `*.ts` depth-bounded, so a nested tree answered
 * `No matches found` — the same text a genuinely absent symbol produces — while
 * the longer `**\/*.ts` spelling found the matches.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlFilesystem } from "../../src/internal-urls/url-filesystem";
import { resolveToolSearchScope } from "../../src/tools/path-utils";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** A tree whose only match for `SYMBOL` is one directory below the root. */
async function nestedTree(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "grep-glob-"));
	tempDirs.push(root);
	await fs.mkdir(path.join(root, "src", "deep"), { recursive: true });
	await fs.writeFile(path.join(root, "top.ts"), "export const SYMBOL = 1;\n");
	await fs.writeFile(path.join(root, "src", "deep", "nested.ts"), "export const SYMBOL = 2;\n");
	await fs.writeFile(path.join(root, "src", "deep", "note.md"), "SYMBOL\n");
	return root;
}

/** The scope entry the find tool builds for `path` + `glob`. */
async function scopeFor(entry: string, cwd: string) {
	return resolveToolSearchScope({
		rawPaths: [entry],
		cwd,
		internalUrlAction: "search",
		filesystem: await InternalUrlFilesystem.create(),
	});
}

describe("find content mode: a bare file glob", () => {
	it("matches at any depth when the tool folds a bare glob onto a path root", async () => {
		const root = await nestedTree();
		const folded = await scopeFor(`${root}/*.ts`, os.tmpdir());
		expect(folded.globFilter).toBe("*.ts");
		// Bare: the walk descends, so the nested file is reachable.
		expect(folded.bareGlob).toBe(true);
	});

	it("agrees with the explicit `**/` spelling", async () => {
		const root = await nestedTree();
		const folded = await scopeFor(`${root}/*.ts`, os.tmpdir());
		const explicit = await scopeFor(`${root}/**/*.ts`, os.tmpdir());
		expect(folded.globFilter).toBe("*.ts");
		expect(explicit.globFilter).toBe("**/*.ts");
		// Different flags, same reach: a bare glob walks, an explicit prefix is
		// carried by the glob itself and walks nothing on its own.
		expect(folded.bareGlob).toBe(true);
		expect(explicit.bareGlob).toBe(false);
		expect(folded.searchPath).toBe(explicit.searchPath);
	});

	it("still limits a directory-prefixed glob to that directory", async () => {
		const root = await nestedTree();
		const prefixed = await scopeFor(`${root}/src/*.ts`, os.tmpdir());
		expect(prefixed.globFilter).toBe("src/*.ts");
		expect(prefixed.bareGlob).toBe(false);
	});

	it("keeps a bare glob typed directly as a path entry bare", async () => {
		const root = await nestedTree();
		const bare = await scopeFor(`${root}/*.ts`.replace(root, "."), root);
		expect(bare.globFilter).toBe("*.ts");
		expect(bare.bareGlob).toBe(true);
	});

	it("does not widen a path with no glob at all", async () => {
		const root = await nestedTree();
		const plain = await scopeFor(root, os.tmpdir());
		expect(plain.globFilter).toBeUndefined();
		expect(plain.bareGlob).toBe(false);
	});
});
