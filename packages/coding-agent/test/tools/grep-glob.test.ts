/**
 * A file glob spelled without a directory prefix matches at any depth, in the
 * find tool's content mode (ZYS-14455).
 *
 * The content mode is `grep`: the find tool folds its `path` and `glob`
 * arguments into one scope entry (`<root>/` plus the glob) and hands it to the
 * search engine, which walks recursively exactly when that entry's glob is bare
 * (`recursive: scope.bareGlob` in tools/grep.ts). Reading the prefix off the
 * entry as typed made a bare `*.ts` depth-bounded, so a nested tree answered
 * `No matches found` — the same text a genuinely absent symbol produces — while
 * the double-star spelling found the matches.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { resolveToolSearchScope } from "@oh-my-pi/pi-coding-agent/tools/path-utils";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** A tree whose only match for `SYMBOL` is one directory below the root. */
async function nestedTree(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "grep-glob-"));
	tempDirs.push(root);
	await fs.mkdir(path.join(root, "src", "deep"), { recursive: true });
	await Bun.write(path.join(root, "top.ts"), "export const SYMBOL = 1;\n");
	await Bun.write(path.join(root, "src", "deep", "nested.ts"), "export const SYMBOL = 2;\n");
	await Bun.write(path.join(root, "src", "deep", "note.md"), "SYMBOL\n");
	return root;
}

/** The scope entry the find tool builds for `path` plus a `glob` argument. */
async function scopeFor(entry: string, cwd: string) {
	return resolveToolSearchScope({
		rawPaths: [entry],
		cwd,
		internalUrlAction: "search",
		filesystem: new InternalUrlFilesystem({ context: {}, tier: "read" }),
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

	it("reaches what the explicit double-star spelling reaches", async () => {
		const root = await nestedTree();
		const folded = await scopeFor(`${root}/*.ts`, os.tmpdir());
		const explicit = await scopeFor(`${root}/**/*.ts`, os.tmpdir());
		expect(folded.globFilter).toBe("*.ts");
		expect(folded.bareGlob).toBe(true);
		expect(explicit.bareGlob).toBe(false);
	});

	// Known gap, acceptance criterion 2. The resolver sees only the entry it is
	// handed, so it cannot tell a glob the caller typed inside a path entry
	// (`src/*.ts`) from one the find tool folded in from its `glob` argument
	// (`<root>/*.ts`), and the fold reads both as bare. The rule belongs at the
	// fold, which is the only place the two are distinguishable.
	it.failing("still limits a directory-prefixed glob to that directory", async () => {
		const root = await nestedTree();
		const prefixed = await scopeFor(`${root}/src/*.ts`, os.tmpdir());
		expect(prefixed.searchPath).toBe(path.join(root, "src"));
		expect(prefixed.globFilter).toBe("*.ts");
		expect(prefixed.bareGlob).toBe(false);
	});

	it("keeps a bare glob typed directly as a path entry bare", async () => {
		const root = await nestedTree();
		const bare = await scopeFor("*.ts", root);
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
