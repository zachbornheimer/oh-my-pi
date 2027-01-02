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

describe("read of a path that does not exist, with no selector", () => {
	let testDir: string;
	let tool: ReadTool;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-missing-path-"));
		await Bun.write(path.join(testDir, "src", "real.ts"), "export const real = 1;\n");
		await Bun.write(path.join(testDir, "src", "other.ts"), "export const other = 2;\n");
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
		["a relative file", "src/nope.ts"],
		["a file under a missing directory", "gone/deeper/nope.ts"],
		["an extensionless name", "nope"],
	])("names %s as missing without any selector syntax", async (_label, input) => {
		const message = await failure(input);
		expect(message).toContain(`Path '${input}' not found`);
		expect(message).toContain("does not exist");
		// The caller wrote no selector, so nothing may send it to fix one.
		expect(message).not.toContain("selector");
		expect(message).not.toContain("50-80");
		expect(message).not.toContain("comma list");
	});

	it("lists the nearest directory that does exist, as the next step", async () => {
		expect(await failure("src/nope.ts")).toContain("`src` exists and holds: other.ts, real.ts");
		// A missing directory walks up to the first one that is there.
		expect(await failure("gone/deeper/nope.ts")).toContain("`.` exists and holds: src/");
	});

	it("resolves an absolute path the same way", async () => {
		const input = path.join(testDir, "src", "nope.ts");
		const message = await failure(input);
		expect(message).toContain(`Path '${input}' not found`);
		expect(message).toContain("exists and holds: other.ts, real.ts");
		expect(message).not.toContain("selector");
	});
});
