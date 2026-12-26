import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import {
	expandDelimitedPathEntries,
	parseFindPattern,
	resolveToolSearchScope,
	splitDelimitedPathEntry,
} from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
<<<<<<< HEAD
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolCallText, toolText } from "../helpers/tool-text";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
=======
import { nameSearchRenderer } from "@oh-my-pi/pi-tui/tools/glob";
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

describe("delimited path expansion", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "delimited-paths-"));
		await fs.mkdir(path.join(tempDir, "apps"), { recursive: true });
		await fs.mkdir(path.join(tempDir, "packages"), { recursive: true });
		await fs.mkdir(path.join(tempDir, "src"), { recursive: true });
		await fs.mkdir(path.join(tempDir, "folder with spaces"), { recursive: true });
		await Bun.write(path.join(tempDir, "apps", "a.txt"), "apps\n");
		await Bun.write(path.join(tempDir, "packages", "b.txt"), "packages\n");
		await Bun.write(path.join(tempDir, "folder with spaces", "file.txt"), "spaces\n");
	});

	afterEach(async () => {
		await removeWithRetries(tempDir);
	});

	const pair = ["apps/a.txt", "packages/b.txt"];
	const missing = ["missing.txt", "packages/b.txt"];
	const spaced = "folder with spaces/file.txt";
	it.each<[string, string[] | null]>([
		["apps/a.txt, packages/b.txt", pair],
		["apps/a.txt;packages/b.txt", pair],
		["apps/a.txt packages/b.txt", pair],
		[spaced, null],
		["src/{a,b}.txt", null],
		["src/{a,b}.txt, packages/b.txt", ["src/{a,b}.txt", "packages/b.txt"]],
		[String.raw`apps/a.txt\,packages/b.txt`, null],
		[String.raw`apps/a.txt\;packages/b.txt`, null],
		[String.raw`folder\ with\ spaces/file.txt packages/b.txt`, null],
		["missing.txt, packages/b.txt", missing],
		["missing.txt;packages/b.txt", missing],
		["missing.txt packages/b.txt", null],
	])("splits path list %s only at applicable delimiters", async (input, expected) => {
		expect(await splitDelimitedPathEntry(input, tempDir)).toEqual(expected);
	});

	it("cleans trailing strong delimiters and expands glob entries", async () => {
		expect(await expandDelimitedPathEntries([spaced, "apps/a.txt,"], tempDir)).toEqual([spaced, "apps/a.txt"]);
		expect(
			await expandDelimitedPathEntries(["apps/**/*.txt, packages/**/*.txt"], tempDir, {
				splitter: parseFindPattern,
			}),
		).toEqual(["apps/**/*.txt", "packages/**/*.txt"]);
	});

	it("splits a semicolon list whose joined string exceeds NAME_MAX (issue #7597)", async () => {
		// Joined bare names exceed NAME_MAX; probing the unsplit entry must not suppress expansion.
		const names: string[] = [];
		for (let i = 0; i < 20; i++) {
			const name = `enametoolong-probe-${String(i).padStart(2, "0")}.txt`;
			await Bun.write(path.join(tempDir, name), "needle\n");
			names.push(name);
		}
		const joined = names.join("; ");
		expect(joined.length).toBeGreaterThan(255);
		expect(await splitDelimitedPathEntry(joined, tempDir)).toEqual(names);
		expect(await expandDelimitedPathEntries([joined], tempDir)).toEqual(names);
	});

	it("normalizes Windows path separators before parsing find globs", async () => {
		expect(parseFindPattern("apps\\**\\*.txt")).toEqual({
			basePath: "apps",
			globPattern: "**/*.txt",
			hasGlob: true,
		});

		const parsed = parseFindPattern("C:\\work\\repo\\src\\**\\*.ts");
		expect(parsed).toEqual({
			basePath: "C:/work/repo/src",
			globPattern: "**/*.ts",
			hasGlob: true,
		});
	});

	it("normalizes Windows separators for search scope globs", async () => {
		const scope = await resolveToolSearchScope({
			rawPaths: ["apps\\**\\*.txt"],
			cwd: tempDir,
			internalUrlAction: "search",
			filesystem: new InternalUrlFilesystem({ context: {}, tier: "read" }),
		});

		expect(scope.searchPath).toBe(path.join(tempDir, "apps"));
		expect(scope.globFilter).toBe("**/*.txt");
	});

	it("refuses a path with an embedded shell flag and names the directory and the flag", async () => {
		const scope = (rawPath: string) =>
			resolveToolSearchScope({
				rawPaths: [rawPath],
				cwd: tempDir,
				internalUrlAction: "search",
				filesystem: new InternalUrlFilesystem({ context: {}, tier: "read" }),
			});

		const error = await scope("/Users/zbornheimer/Developer --include=builtin-registry.ts").catch(e => e);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).not.toContain("Path not found");
		expect(error.message).toContain("/Users/zbornheimer/Developer");
		expect(error.message).toContain("--include=builtin-registry.ts");

		// A genuinely missing directory keeps the plain message.
		await expect(scope("no-such-dir")).rejects.toThrow("Path not found: no-such-dir");
		// An existing directory with spaces still resolves.
		const ok = await scope("folder with spaces");
		expect(ok.isDirectory).toBe(true);
	});
});

<<<<<<< HEAD
describe("glob tool card", () => {
	it("accepts a single string paths value before validation", () => {
		const args = { paths: "src/**/*.ts" };
		const renderings = [
			toolCallText(new ToolCall({ id: "call-1", name: "glob", args }), 160),
			toolText({
				name: "glob",
				args,
				result: { content: [{ type: "text", text: "src/index.ts\n" }] },
				partial: true,
				width: 160,
			}),
			toolText({
				name: "glob",
				args,
				result: { content: [{ type: "text", text: "" }], details: { fileCount: 0, files: [] } },
				partial: true,
				width: 160,
			}),
			toolText({
				name: "glob",
=======
describe("nameSearchRenderer", () => {
	it("accepts a single string paths value before validation", async () => {
		const args = { paths: "src/**/*.ts" };
		const renderings = [
			nameSearchRenderer.renderCall(args, renderOptions, uiTheme),
			nameSearchRenderer.renderResult(
				{ content: [{ type: "text", text: "src/index.ts\n" }] },
				renderOptions,
				uiTheme,
				args,
			),
			nameSearchRenderer.renderResult(
				{ content: [{ type: "text", text: "" }], details: { fileCount: 0, files: [] } },
				renderOptions,
				uiTheme,
				args,
			),
			nameSearchRenderer.renderResult(
				{ content: [{ type: "text", text: "src/index.ts" }], details: { fileCount: 1, files: ["src/index.ts"] } },
				renderOptions,
				uiTheme,
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
				args,
				result: {
					content: [{ type: "text", text: "src/index.ts" }],
					details: { fileCount: 1, files: ["src/index.ts"] },
				},
				partial: true,
				width: 160,
			}),
		];

		for (const rendered of renderings) {
			expect(rendered).toContain("src/**/*.ts");
		}
	});
});
