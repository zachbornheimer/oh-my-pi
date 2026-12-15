/**
 * A bare file glob matches at any depth, in the find tool's content mode
 * (ZYS-14455).
 *
 * The find tool owns a `glob` argument plus a path root and folds the two into
 * one scope entry (`<root>/` plus the glob) before the resolver sees them, so
 * that entry holds a slash whatever the glob says: reading depth off the entry
 * made `*.ts` depth-bounded and a nested tree answered `No matches found`, the
 * same text a genuinely absent symbol produces. The caller that owns the glob
 * declares it with `globAnyDepth`, and the glob's own prefix then decides.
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

/** A tree whose only match for `SYMBOL` sits one directory below the root. */
async function tree(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "grep-glob-"));
	tempDirs.push(root);
	await fs.mkdir(path.join(root, "src", "deep"), { recursive: true });
	await Bun.write(path.join(root, "top.ts"), "export const SYMBOL = 1;\n");
	await Bun.write(path.join(root, "src", "deep", "nested.ts"), "export const SYMBOL = 2;\n");
	return root;
}

/** The scope entry the find tool builds for a path root plus a `glob` argument. */
async function scopeFor(entry: string, cwd: string, globAnyDepth?: boolean) {
	return resolveToolSearchScope({
		rawPaths: [entry],
		cwd,
		internalUrlAction: "search",
		filesystem: new InternalUrlFilesystem({ context: {}, tier: "read" }),
		...(globAnyDepth === undefined ? {} : { globAnyDepth }),
	});
}

describe("find content mode: a bare file glob", () => {
	it("matches at any depth when the caller declares a bare glob argument", async () => {
		const root = await tree();
		const folded = await scopeFor(`${root}/*.ts`, os.tmpdir(), true);
		expect(folded.globFilter).toBe("*.ts");
		expect(folded.bareGlob).toBe(true);
	});

	it("keeps a directory-prefixed glob argument bounded", async () => {
		const root = await tree();
		// A caller whose glob argument carries a prefix composes the entry as
		// `<root>/src/*.ts` and declares nothing, so the entry's spelling decides.
		const prefixed = await scopeFor(`${root}/src/*.ts`, os.tmpdir());
		expect(prefixed.searchPath).toBe(path.join(root, "src"));
		expect(prefixed.globFilter).toBe("*.ts");
		expect(prefixed.bareGlob).toBe(false);
	});

	it("keeps the explicit double-star spelling bounded", async () => {
		const root = await tree();
		const explicit = await scopeFor(`${root}/**/*.ts`, os.tmpdir(), true);
		expect(explicit.bareGlob).toBe(false);
	});

	it("leaves a path entry's own glob spelling as the depth rule", async () => {
		const root = await tree();
		const typed = await scopeFor("*.ts", root);
		expect(typed.globFilter).toBe("*.ts");
		expect(typed.bareGlob).toBe(true);
		const typedNested = await scopeFor(path.join(root, "src", "*.ts"), os.tmpdir());
		expect(typedNested.bareGlob).toBe(false);
	});

	it("does not widen a path with no glob at all", async () => {
		const root = await tree();
		const plain = await scopeFor(root, os.tmpdir());
		expect(plain.globFilter).toBeUndefined();
		expect(plain.bareGlob).toBe(false);
	});
});
