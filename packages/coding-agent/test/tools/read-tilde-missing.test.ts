import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { missingPathRecovery } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function session(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

describe("read of a missing `~` path", () => {
	let cwd: string;
	let homeDir: string;
	let tildeDir: string;

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "read-tilde-cwd-"));
		// `os.homedir()` is the real home even when HOME is overridden, so the fixture lives under it.
		homeDir = await fs.mkdtemp(path.join(os.homedir(), ".read-tilde-"));
		tildeDir = `~/${path.basename(homeDir)}`;
		await Bun.write(path.join(homeDir, "docs", "present.md"), "hi\n");
		await Bun.write(path.join(cwd, "cwd-only.txt"), "x\n");
	});

	afterEach(async () => {
		await removeWithRetries(cwd);
		await removeWithRetries(homeDir);
	});

	it("reads an existing `~` file", async () => {
		const result = await new ReadTool(session(cwd)).execute("r1", { path: `${tildeDir}/docs/present.md` });
		expect(JSON.stringify(result.content)).toContain("hi");
	});

	it("lists the nearest existing directory under home, not the cwd", async () => {
		const recovery = await missingPathRecovery(`${tildeDir}/docs/absent.md`, cwd);
		expect(recovery).toContain("present.md");
		expect(recovery).not.toContain("cwd-only.txt");
	});

	it("does not offer a cwd suffix match for a home-anchored path", async () => {
		await Bun.write(path.join(cwd, "absent.md"), "decoy\n");
		const recovery = await missingPathRecovery(`${tildeDir}/docs/absent.md`, cwd);
		expect(recovery).not.toContain("Did you mean `absent.md`");
	});

	it("names home-relative content in the read error for a missing `~` file", async () => {
		const error = await new ReadTool(session(cwd))
			.execute("r2", { path: `${tildeDir}/docs/absent.md` })
			.then(() => "", (e: Error) => e.message);
		expect(error).toContain("present.md");
		expect(error).not.toContain("cwd-only.txt");
	});
});
