import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** The selector grammar a failed read quotes when the argument carried a selector. */
const GRAMMAR = "a selector is 50-80, 50+150, :-60, or a comma list such as 5-16,960-973";

describe("read of a path whose selector is malformed", () => {
	let testDir: string;
	let tool: ReadTool;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-selector-error-"));
		await Bun.write(path.join(testDir, "data.txt"), "one\ntwo\nthree\nfour\n");
		tool = new ReadTool({
			cwd: testDir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		} satisfies ToolSession);
	});

	afterEach(async () => {
		await fs.rm(testDir, { recursive: true, force: true });
	});

	/** The message the read of `input` fails with. */
	async function failure(input: string): Promise<string> {
		try {
			await tool.execute("read", { path: input });
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		throw new Error(`read of ${input} did not fail`);
	}

	it.each([
		// An incomplete count is never peeled, so the whole argument is looked up as a filename.
		["an incomplete count on a real file", "data.txt:2+"],
		["a line:column on a missing file", "nope.txt:62:105"],
		["a doubled range dash", "data.txt:2--3"],
	])("quotes the selector grammar for %s", async (_label, input) => {
		const message = await failure(input);
		expect(message).toContain(`Path '${input}' not found`);
		expect(message).toContain(GRAMMAR);
	});

	it("explains a line:column on a real file and still quotes the grammar", async () => {
		const message = await failure("data.txt:3:1");
		expect(message).toContain("Invalid line selector ':3:1'. Use :3 for a single line.");
		expect(message).toContain(GRAMMAR);
	});

	it("says which path was looked up when a well-formed selector was peeled off a missing file", async () => {
		const message = await failure("nope.txt:2-3");
		expect(message).toContain("Path 'nope.txt:2-3' not found");
		expect(message).toContain("'nope.txt' was read after peeling a trailing selector");
		expect(message).toContain(GRAMMAR);
	});
});
