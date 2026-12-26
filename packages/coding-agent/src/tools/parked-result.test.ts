import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../config/settings";
import type { ToolSession } from ".";
import { buildParkedBashOutcome } from "./parked-result";

function session(): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({}),
	} as unknown as ToolSession;
}

async function jobWithOutput(output: string): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-parked-result-"));
	await Bun.write(path.join(directory, "output"), output);
	return directory;
}

describe("parked bash result parity", () => {
	it("redacts a secret printed by the parked job before it reaches the transcript", async () => {
		const directory = await jobWithOutput("API_KEY=supersecret-value\n");
		try {
			const outcome = await buildParkedBashOutcome(
				session(),
				{ text: "", isError: false, dir: directory, exitCode: 0 },
				text => text.replaceAll("supersecret-value", "[redacted]"),
			);
			expect(outcome.text).toContain("[redacted]");
			expect(outcome.text).not.toContain("supersecret-value");
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("keeps the start of large output instead of only the tail", async () => {
		const lines = Array.from({ length: 20_000 }, (_, index) => `line-${index}`);
		const directory = await jobWithOutput(`${lines.join("\n")}\n`);
		try {
			const outcome = await buildParkedBashOutcome(session(), {
				text: "",
				isError: false,
				dir: directory,
				exitCode: 0,
			});
			expect(outcome.text).toContain("line-0");
			expect(outcome.text).toContain("line-19999");
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
