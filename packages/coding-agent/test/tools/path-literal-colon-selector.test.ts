import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { splitPathAndSel } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import {
	expandPath,
	probeLiteralPathExists,
	resolveToCwd,
	splitPathAndSelPreferringLiteral,
	splitPathAndSelPreferringLiteralSync,
} from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { GrepOutputMode } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runGrepCommand } from "../../src/cli/grep-cli";
<<<<<<< HEAD
import { GrepTool } from "../../src/tools/grep";
import { initTheme } from "../../src/ui/theme/service";
=======
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { ContentSearch } from "../../src/tools/jfind/content-search";
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text)
		.join("\n");
}

let temp: TempDir;
let session: ToolSession;
beforeEach(() => {
	temp = TempDir.createSync("@omp-colon-path-");
	session = {
		cwd: temp.path(),
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"grep.contextBefore": 0,
			"grep.contextAfter": 0,
			"read.summarize.enabled": false,
			"edit.mode": "patch",
		}),
	};
});
afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	temp.removeSync();
});

async function write(file: string, body: string | Uint8Array): Promise<string> {
	const absolute = path.join(session.cwd, file);
	await Bun.write(absolute, body);
	return absolute;
}

async function read(file: string): Promise<string> {
	return text(await new ReadTool(session).execute("read-colon", { path: file }));
}

async function grep(file: string, pattern = "needle"): Promise<string> {
	return text(await new GrepTool(session).execute("grep-colon", { path: file, pattern }));
}

async function expectBothSplits(file: string, expected: { path: string; sel?: string }) {
	expect(await splitPathAndSelPreferringLiteral(file, session.cwd)).toEqual(expected);
	expect(splitPathAndSelPreferringLiteralSync(file, session.cwd)).toEqual(expected);
}

async function underWindows(run: () => Promise<void>) {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	try {
		await run();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

const posixOnly = process.platform === "win32";
const emptyZip = new Uint8Array(22);
emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
const sqliteHeader = new Uint8Array(4096);
sqliteHeader.set(Buffer.from("SQLite format 3\0"));

describe("literal colon filename resolution (#4618)", () => {
	it("interprets a range until a real literal name exists, unlike the strict splitter", async () => {
		const file = "notes:1-2";
		const strict = { path: "notes", sel: "1-2" };
		expect(splitPathAndSel(file)).toEqual(strict);
		await expectBothSplits(file, strict);
		await write("notes", "base line\n");
		await write(file, "literal file\n");
		await expectBothSplits(file, { path: file });
		const output = await read(file);
		expect(output).toContain("literal file");
		expect(output).not.toContain("base line");
	});

	it("prefers raw-looking names and dangling symlinks", async () => {
		await write("log:raw", "literal raw file\n");
		await expectBothSplits("log:raw", { path: "log:raw" });
		const dangling = path.join(session.cwd, "missing:1-2");
		await fs.promises.symlink(path.join(session.cwd, "missing"), dangling);
		expect(await probeLiteralPathExists(dangling, session.cwd)).toBe("exists");
		await expectBothSplits(dangling, { path: dangling });
	});

	it("treats overlong components as missing so delimited splits can continue (#7597)", async () => {
		expect(await probeLiteralPathExists("x".repeat(300), session.cwd)).toBe("missing");
	});

	it("uses only confirmed Windows literal paths, not an indeterminate lstat", async () => {
		const file = "base.txt:1-2";
		const absolute = await write(file, "stream\n");
		await underWindows(async () => {
			await expectBothSplits(file, { path: file });
			await fs.promises.rm(absolute);
			const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
			spyOn(fs.promises, "lstat").mockRejectedValue(busy);
			spyOn(fs, "lstatSync").mockImplementation(() => {
				throw busy;
			});
			await expectBothSplits(file, { path: "base.txt", sel: "1-2" });
		});
	});

	it("preserves a range if Windows lstat reports a nonexistent NTFS stream as present", async () => {
		const base = await write("notes.md", "line one\nline two\nline three\n");
		const stream = `${base}:1-2`;
		const stat = await fs.promises.lstat(base);
		const { lstatSync } = fs;
		const { lstat } = fs.promises;
		const bunFile = Bun.file.bind(Bun);
		await underWindows(async () => {
			spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) =>
				String(file) === stream ? stat : lstat(file)) as typeof lstat);
			spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike) =>
				String(file) === stream ? stat : lstatSync(file)) as typeof lstatSync);
			spyOn(Bun, "file").mockImplementation((source, options) => {
				const file = bunFile(source as string, options);
				if (source === stream) file.stat = async () => stat;
				return file;
			});
			await expectBothSplits(stream, { path: base, sel: "1-2" });
			const output = await read(stream);
			expect(output).toContain("line one");
			expect(output).toContain("line two");
			expect(output).not.toContain("ENOENT");
		});
	});

	it.skipIf(posixOnly)("handles escapes before testing the literal path in read and grep", async () => {
		const file = "dir/a\\ b:1-2";
		await write("dir/a b:1-2", "escaped literal needle\n");
		await expectBothSplits(file, { path: file });
		for (const output of [await read(file), await grep(file)]) expect(output).toContain("escaped literal needle");
	});

	it.each([
		["data.zip", emptyZip, true],
		["notes.db", sqliteHeader, false],
	] as const)("prefers a literal colon file to the virtual resolver for %s", async (base, bytes, searchable) => {
		await write(base, bytes);
		const file = await write(`${base}:1-2`, "literal file needle\n");
		expect(await read(file)).toContain("literal file needle");
		if (searchable) expect(await grep(file)).toContain("literal file needle");
	});

	it("keeps a literal file name containing the grep path-list separator", async () => {
		const file = await write("a;b:1-2", "literal semicolon needle\n");
		expect(await grep(file)).toContain("literal semicolon needle");
	});

<<<<<<< HEAD
	it.each(["{proposal} {acme} offer.md", "a;b[1].md"])("ranges a literal glob-shaped grep path: %s", async name => {
		const file = await write(name, "needle included\nignored\nneedle excluded\n");
		const output = await grep(`${file}:1-2`);
		expect(output).toContain("needle included");
		expect(output).not.toContain("needle excluded");
	});

	it("honors line selectors in read and grep when only the base file exists", async () => {
		const lines = ["first row", "needle one", "needle two", ...Array(35).fill("other row"), "needle excluded"];
		const file = await write("notes.txt", lines.join("\n"));
		const noncanonical = `${path.dirname(file).replaceAll("\\", "/")}/./notes.txt:2-3`;
		for (const output of [await read(`${file}:2-3`), await grep(noncanonical)]) {
			expect(output).toContain("needle one");
			expect(output).toContain("needle two");
			expect(output).not.toContain("needle excluded");
=======
			const tool = new ContentSearch(createSession());
			const result = await tool.execute("grep-escaped-literal", {
				pattern: "needle",
				path: "dir/a\\ b:1-2",
			});
			const output = getText(result);

			expect(output).toContain("escaped literal needle");
		});

		it("searches a literal file whose name contains a semicolon and selector-shaped tail (`a;b:1-2`)", async () => {
			// Semicolon is the delimited-path separator; without a raw-literal
			// probe in `splitDelimitedPathEntry`, expandDelimitedPathEntries would
			// split `a;b:1-2` into `["a", "b:1-2"]` before grep saw the literal file.
			const literal = path.join(tmpDir, "a;b:1-2");
			await Bun.write(literal, "delimited literal needle\n");

			const tool = new ContentSearch(createSession());
			const result = await tool.execute("grep-literal-semicolon-selector", {
				pattern: "needle",
				path: literal,
			});
			const output = getText(result);

			expect(output).toContain("delimited literal needle");
			expect(output).not.toMatch(/not found/i);
		});

		it("searches a literal file that looks like an archive selector (`data.zip:1-2`)", async () => {
			// The base archive exists too; grep must not rematerialize the raw
			// literal path as archive `data.zip` plus phantom member `1-2`.
			const baseArchive = path.join(tmpDir, "data.zip");
			await Bun.write(baseArchive, EMPTY_ZIP_EOCD);
			const literal = path.join(tmpDir, "data.zip:1-2");
			await Bun.write(literal, "literal archive needle\n");

			const tool = new ContentSearch(createSession());
			const result = await tool.execute("grep-literal-zip-selector", {
				pattern: "needle",
				path: literal,
			});
			const output = getText(result);

			expect(output).toContain("literal archive needle");
		});

		it("applies line ranges to an existing file whose name contains glob characters", async () => {
			const literal = path.join(tmpDir, "{proposal} {acme} offer.md");
			await Bun.write(literal, "offer included\nignored\noffer excluded\n");

			const tool = new ContentSearch(createSession());
			const result = await tool.execute("grep-ranged-brace-literal", {
				pattern: "offer",
				path: `${literal}:1-2`,
			});
			const output = getText(result);

			expect(output).toContain("offer included");
			expect(output).not.toContain("offer excluded");
		});

		it("preserves ranged glob-named files before delimiter expansion", async () => {
			const literal = path.join(tmpDir, "a;b[1].md");
			await Bun.write(literal, "needle included\nignored\nneedle excluded\n");

			const tool = new ContentSearch(createSession());
			const result = await tool.execute("grep-ranged-delimiter-literal", {
				pattern: "needle",
				path: `${literal}:1-2`,
			});
			const output = getText(result);

			expect(output).toContain("needle included");
			expect(output).not.toContain("needle excluded");
		});

		it("preserves `:N-M` line-range filtering when the literal file does not exist", async () => {
			const absolute = path.join(tmpDir, "notes.txt");
			await Bun.write(absolute, "one\ntwo\nthree\nfour\n");

			const tool = new ContentSearch(createSession());
			const rangedResult = await tool.execute("grep-range-filter", {
				pattern: ".",
				// The native absolute match may retain both C:/ separators and a non-canonical /./ segment.
				path: `${path.dirname(absolute).replaceAll("\\", "/")}/./notes.txt:1-2`,
			});
			const rangedOutput = getText(rangedResult);

			expect(rangedOutput).toContain("one");
			expect(rangedOutput).toContain("two");
			// Lines outside the range are filtered out.
			expect(rangedOutput).not.toContain("three");
			expect(rangedOutput).not.toContain("four");
		});
	});
});

// Regression: some models intermittently prefix an otherwise-valid path with a
// stray leading `:` (e.g. `:/abs/path`, `:../rel`). The literal `:/abs/path`
// does not exist on disk, so the #4618 literal-preferring probe cannot save it;
// `expandPath` strips the mangled prefix before resolution so `read`, `grep`,
// and `edit` all open the intended file — see issue #5508.
describe("leading-colon path recovery (issue #5508)", () => {
	let tmpDir: string;
	const sessionSettings = Settings.isolated({
		"grep.contextBefore": 0,
		"grep.contextAfter": 0,
		"edit.mode": "patch",
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "leading-colon-"));
	});

	afterEach(async () => {
		resetSettingsForTest();
		await removeWithRetries(tmpDir);
	});

	function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
		return {
			cwd: tmpDir,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			getSessionId: () => null,
			getPlanModeState: () => undefined,
			settings: sessionSettings,
			...overrides,
		} as unknown as ToolSession;
	}

	it("strips a leading colon before an absolute path in resolveToCwd", () => {
		expect(resolveToCwd(":/tmp/omp-colon-test.txt", tmpDir)).toBe("/tmp/omp-colon-test.txt");
	});

	it("strips a leading colon before `./` and `../` relative paths in resolveToCwd", () => {
		expect(resolveToCwd(":./sub/file.md", tmpDir)).toBe(path.join(tmpDir, "sub/file.md"));
		expect(resolveToCwd(":../sibling.md", tmpDir)).toBe(path.resolve(tmpDir, "../sibling.md"));
	});

	it("does not strip a colon that is not a mangled path prefix", () => {
		// `:selector` shapes and bare tokens must round-trip unchanged — the
		// lookahead only fires before `/`, `~/`, `./`, or `../`.
		expect(resolveToCwd(":raw", tmpDir)).toBe(path.join(tmpDir, ":raw"));
		expect(resolveToCwd(":name.txt", tmpDir)).toBe(path.join(tmpDir, ":name.txt"));
	});

	it("strips a leading colon before Windows path shapes in expandPath (issue #5624)", () => {
		// Windows native paths mangled with a stray leading colon: drive-letter
		// absolutes and `\`/`.\`/`..\` relative forms. expandPath runs before any
		// path.resolve, so the strip is platform-independent.
		expect(expandPath(":C:\\repo\\file.ts")).toBe("C:\\repo\\file.ts");
		expect(expandPath(":.\\src")).toBe(".\\src");
		expect(expandPath(":..\\sibling")).toBe("..\\sibling");
		expect(expandPath(":\\\\server\\share")).toBe("\\\\server\\share");
	});

	it("does not strip a colon before a bare drive letter without a path (expandPath)", () => {
		// `:selector` shapes still round-trip; the drive-letter branch requires
		// the `<letter>:` colon to follow, distinguishing `:C:\x` from `:cache`.
		expect(expandPath(":raw")).toBe(":raw");
		expect(expandPath(":cache")).toBe(":cache");
	});

	it("read opens a file addressed with a leading colon", async () => {
		const abs = path.join(tmpDir, "colon-read.txt");
		await Bun.write(abs, "test line A\ntest line B\n");

		const result = await new ReadTool(createSession()).execute("read-leading-colon", { path: `:${abs}` });
		const output = getText(result);

		expect(output).toContain("test line A");
		expect(output).not.toMatch(/not found/i);
	});

	it("read opens a relative file addressed with a leading colon", async () => {
		await Bun.write(path.join(tmpDir, "rel.txt"), "relative body\n");

		const result = await new ReadTool(createSession()).execute("read-leading-colon-rel", { path: ":./rel.txt" });
		const output = getText(result);

		expect(output).toContain("relative body");
		expect(output).not.toMatch(/not found/i);
	});

	it("grep searches a file addressed with a leading colon", async () => {
		const abs = path.join(tmpDir, "colon-grep.txt");
		await Bun.write(abs, "needle here\nsecond line\n");

		const result = await new ContentSearch(createSession()).execute("grep-leading-colon", {
			pattern: "needle",
			path: `:${abs}`,
		});
		const output = getText(result);

		expect(output).toContain("needle");
		expect(output).not.toMatch(/not found/i);
	});

	it("edit updates a file addressed with a leading colon", async () => {
		const abs = path.join(tmpDir, "colon-edit.txt");
		await Bun.write(abs, "needle here\nsecond\n");
		await Settings.init({ inMemory: true, cwd: tmpDir });

		const result = await new EditTool(createSession()).execute("edit-leading-colon", {
			path: `:${abs}`,
			edits: [{ op: "update", diff: "@@\n-needle here\n+replaced" }],
		});

		expect(result.isError).toBeFalsy();
		expect(getText(result)).not.toMatch(/not found/i);
		expect(await Bun.file(abs).text()).toBe("replaced\nsecond\n");
	});
});

// Regression: the `omp grep` CLI subcommand resolved its path argument with a
// bare `path.resolve`, bypassing `expandPath`, so the leading-colon strip from
// #5529 never reached it — see issue #5624.
describe("grep CLI subcommand leading-colon path (issue #5624)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "grep-cli-colon-"));
		await initTheme();
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	it("strips a leading colon before an absolute path", async () => {
		const abs = path.join(tmpDir, "colon-grep-cli.txt");
		await Bun.write(abs, "needle line A\nneedle line B\n");

		const lines: string[] = [];
		const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		const errSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
		try {
			await runGrepCommand({
				pattern: "needle",
				path: `:${abs}`,
				limit: 20,
				context: 2,
				mode: GrepOutputMode.Content,
				gitignore: true,
			});
		} finally {
			logSpy.mockRestore();
			errSpy.mockRestore();
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		}
	});
});

describe("leading-colon path recovery (#5508)", () => {
	it.each(["/tmp/file", "./file", "../file"])("strips the stray colon before %s", name => {
		expect(resolveToCwd(`:${name}`, session.cwd)).toBe(path.resolve(session.cwd, name));
	});

	it.each(["C:\\repo\\file.ts", ".\\src", "..\\sibling", "\\\\server\\share"])(
		"strips a colon before Windows path %s (#5624)",
		name => {
			expect(expandPath(`:${name}`)).toBe(name);
		},
	);

	it.each([":raw", ":name.txt", ":cache"])("keeps a colon that is not a mangled path prefix: %s", name => {
		expect(expandPath(name)).toBe(name);
		expect(resolveToCwd(name, session.cwd)).toBe(path.join(session.cwd, name));
	});

	it("lets read and grep open a file addressed with a leading colon", async () => {
		const file = await write("notes.txt", "needle here\n");
		for (const output of [await read(`:${file}`), await read(":./notes.txt"), await grep(`:${file}`)]) {
			expect(output).toContain("needle here");
		}
	});

	it("lets edit update a file addressed with a leading colon", async () => {
		const file = await write("notes.txt", "old text\nkeep me\n");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: session.cwd });
		const result = await new EditTool(session).execute("edit-colon", {
			path: `:${file}`,
			edits: [{ op: "update", diff: "@@\n-old text\n+new text" }],
		});
		expect(result.isError).toBeFalsy();
		expect(await Bun.file(file).text()).toBe("new text\nkeep me\n");
	});

	it("lets the grep CLI search an absolute path with a leading colon (#5624)", async () => {
		initTheme();
		const file = await write("notes.txt", "needle here\n");
		const output: string[] = [];
		for (const method of ["log", "error"] as const) {
			spyOn(console, method).mockImplementation((...args: unknown[]) => {
				output.push(args.map(String).join(" "));
			});
		}
		await runGrepCommand({
			pattern: "needle",
			path: `:${file}`,
			limit: 20,
			context: 2,
			mode: GrepOutputMode.Content,
			gitignore: true,
		});
		expect(output.join("\n")).toContain(`Searching in: ${file}`);
		expect(output.join("\n")).toContain("needle here");
	});
});

it("names the expected path type for non-string input (#16618)", () => {
	expect(() => resolveToCwd(123 as never, session.cwd)).toThrow("Expected a file path string; got number.");
	expect(() => expandPath(null as never)).toThrow("Expected a file path string; got null.");
});
