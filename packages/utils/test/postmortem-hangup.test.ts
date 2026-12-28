import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";

const childPath = path.join(import.meta.dir, "postmortem-hangup-child.ts");

/** Send a real SIGHUP to a process with OMP's handlers; report how it ended. */
async function hangUp(mode: "keep" | "end"): Promise<{ exitCode: number; survived: boolean }> {
	const result = await $`${process.execPath} ${childPath} ${mode}`.quiet().nothrow();
	return { exitCode: result.exitCode, survived: result.text().includes("survived") };
}

describe.skipIf(process.platform === "win32")("SIGHUP from a closed terminal", () => {
	it("leaves a process that outlives its terminal running", async () => {
		expect(await hangUp("keep")).toEqual({ exitCode: 0, survived: true });
	});

	it("still ends a process that does not", async () => {
		expect(await hangUp("end")).toEqual({ exitCode: 129, survived: false });
	});
});
