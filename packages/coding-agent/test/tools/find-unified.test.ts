import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { FindTool } from "../../src/tools/jfind";
import { contentParams, inferFindMode, resolveFindCall, scopeWithGlob } from "../../src/tools/jfind/modes";
import { missingPathRecovery } from "../../src/tools/path-utils";

const text = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map(entry => entry.text ?? "").join("\n");
describe("unified find routing", () => {
	let dir: string;
	let find: FindTool;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "find-unified-"));
		await fs.mkdir(path.join(dir, "src"));
		await fs.writeFile(path.join(dir, "src/retry.ts"), "export const MaxRetries = 3;\n");
		await fs.writeFile(path.join(dir, "notes.md"), "MaxRetries notes\n");
		find = new FindTool({
			cwd: dir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		} as ToolSession);
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});
	it("selects deterministic modes without a judge", async () => {
		const contents = await find.execute("c", { pattern: "MaxRetries", glob: "*.ts" });
		expect(text(contents)).toContain("retry.ts");
		expect(text(contents)).not.toContain("notes.md");
		expect(contents.details).toMatchObject({ mode: "content" });
		const names = await find.execute("n", { glob: "**/*.md" });
		expect(text(names)).toContain("notes.md");
		expect(text(names)).not.toContain("retry.ts");
		expect(names.details).toMatchObject({ mode: "names" });
		expect(text(await find.execute("d", { path: "src" }))).toContain("retry.ts");
	});
	it("reports case-only misses and exact query precedence", async () => {
		expect(text(await find.execute("m", { pattern: "maxretries" }))).toContain("`case: false`");
		expect(text(await find.execute("h", { pattern: "maxretries", case: false }))).toContain("retry.ts");
		expect(text(await find.execute("z", { pattern: "not-present-zzz" }))).not.toContain(
			"Matches exist ignoring case",
		);
		const mixed = await find.execute("x", { query: "retry behavior", pattern: "MaxRetries" });
		expect(text(mixed)).toContain("`query` was not used");
		expect(mixed.details).toMatchObject({ mode: "content" });
	});
	it("recovers missing paths and case corrections", async () => {
		await expect(find.execute("p", { pattern: "x", path: "src/nope/deeper.ts" })).rejects.toThrow(
			/`src` exists and holds: .*retry\.ts/,
		);
		await expect(find.execute("q", { pattern: "x", path: "SRC/retry.ts" })).rejects.toThrow(/Did you mean/);
		expect(await missingPathRecovery("src/RETRY.ts", dir)).toContain("case-sensitive");
		expect(await missingPathRecovery("local://missing", dir)).toBeUndefined();
	});
	it("ignores echoed defaults and reports meaningful unused arguments", async () => {
		expect(
			resolveFindCall({ path: "src", case: true, hidden: false, gitignore: true, limit: 50, skip: 0 }).notes,
		).toEqual([]);
		expect(resolveFindCall({ pattern: "x", hidden: true }).notes[0]).toContain("does not apply");
		expect(
			text(await find.execute("e", { pattern: "MaxRetries", case: true, gitignore: true, skip: 0 })),
		).not.toContain("not used");
		await expect(find.execute("bad", {})).rejects.toThrow(/`query`[\s\S]*`pattern`[\s\S]*`glob`/);
	});
	it("joins root/glob cross-products and keeps exclusions", () => {
		expect(inferFindMode({ query: "q", pattern: "p" })).toBe("content");
		expect(inferFindMode({ query: "q" })).toBe("semantic");
		expect(scopeWithGlob("src;lib/", "*.ts;*.tsx")).toBe("src/*.ts;src/*.tsx;lib/*.ts;lib/*.tsx");
		expect(scopeWithGlob("src;!**/*.test.ts", "*.ts")).toBe("src/*.ts;!**/*.test.ts");
		expect(() => scopeWithGlob("src/**/*.ts", "*.md")).toThrow(/already contains a glob/);
	});
	it("matches a bare content glob below the root and keeps a typed prefix bounded", async () => {
		await fs.mkdir(path.join(dir, "nested/deep"), { recursive: true });
		await fs.writeFile(path.join(dir, "nested/deep/c.ts"), "export const MaxRetries = 9;\n");
		await fs.mkdir(path.join(dir, "src/nested"), { recursive: true });
		await fs.writeFile(path.join(dir, "src/nested/d.ts"), "export const MaxRetries = 4;\n");
		const bare = await find.execute("bare", { pattern: "MaxRetries", path: ".", glob: "*.ts" });
		expect(text(bare)).toContain("## c.ts");
		expect(text(bare)).toContain("### d.ts");
		expect(text(bare)).toBe(text(await find.execute("star", { pattern: "MaxRetries", path: ".", glob: "**/*.ts" })));
		const bounded = await find.execute("bounded", { pattern: "MaxRetries", path: ".", glob: "src/*.ts" });
		expect(text(bounded)).toContain("retry.ts");
		expect(text(bounded)).not.toContain("d.ts");
		expect(text(await find.execute("noGlob", { pattern: "MaxRetries", path: "src" }))).toContain("retry.ts");
		expect(contentParams({ pattern: "MaxRetries", path: "src", glob: "*.ts" })).toMatchObject({ globAnyDepth: true });
		expect(contentParams({ pattern: "MaxRetries", path: ".", glob: "src/*.ts" })).not.toHaveProperty("globAnyDepth");
		const multi = await find.execute("multi", { pattern: "MaxRetries", path: "src;nested", glob: "*.ts" });
		expect(text(multi)).toContain("retry.ts");
		expect(text(multi)).toContain("## c.ts");
	});
});
