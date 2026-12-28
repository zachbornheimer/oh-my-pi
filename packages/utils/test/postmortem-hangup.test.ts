import { describe, expect, it } from "bun:test";
import * as path from "node:path";

const postmortemPath = path.join(import.meta.dir, "../src/postmortem.ts");

/** Send a real SIGHUP to a process with OMP's handlers; report how it ended. */
async function hangUp(keepAlive: boolean): Promise<{ exitCode: number; survived: boolean }> {
	const script = `
		import * as postmortem from ${JSON.stringify(postmortemPath)};
		postmortem.installProcessHandlers();
		postmortem.ignoreHangupWhile(() => ${keepAlive});
		process.kill(process.pid, "SIGHUP");
		// Real clock: fake timers cannot drive a kernel signal or the exit it causes in this child.
		setTimeout(() => { process.stdout.write("survived"); process.exit(0); }, 500);
	`;
	const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "ignore" });
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return { exitCode, survived: stdout.includes("survived") };
}

describe.skipIf(process.platform === "win32")("SIGHUP from a closed terminal", () => {
	it("leaves a process that outlives its terminal running", async () => {
		expect(await hangUp(true)).toEqual({ exitCode: 0, survived: true });
	});

	it("still ends a process that does not", async () => {
		expect(await hangUp(false)).toEqual({ exitCode: 129, survived: false });
	});
});
