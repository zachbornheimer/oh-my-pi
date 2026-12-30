import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { lineReader } from "../../src/irc/mesh-protocol";
import { IsolatedDaemon, waitFor } from "./daemon-harness";

setDefaultTimeout(120_000);

const FIXTURE = path.join(import.meta.dir, "mesh-session.ts");
const SESSION_ID = "019e84ed-b4cc-7000-9c87-5afe6df992c1";

interface FixtureLine {
	sessionId?: string;
	file?: string;
	user?: string;
	attribution?: string;
}

let harness: IsolatedDaemon | undefined;
const running: ChildProcess[] = [];

async function stop(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const gone = once(child, "exit");
	child.kill();
	await gone;
}

afterEach(async () => {
	for (const child of running.splice(0)) await stop(child);
	await harness?.dispose();
	harness = undefined;
});

function start(root: string, resume?: string): { child: ChildProcess; lines: FixtureLine[] } {
	const child = fork(FIXTURE, [root, ...(resume ? [resume] : [])], {
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: root,
			PI_NO_TITLE: "1",
			OMPCODE: undefined,
			MESH_SESSION_OFFLINE: "1",
		},
		stdio: ["ignore", "pipe", "inherit", "ipc"],
	});
	running.push(child);
	const lines: FixtureLine[] = [];
	const read = lineReader(message => lines.push(message as FixtureLine));
	void (async () => {
		for await (const chunk of child.stdout!) read(chunk);
	})();
	return { child, lines };
}

describe("mesh-session fixture", () => {
	it("exits with a clear error when the temp root argument is missing", async () => {
		const proc = Bun.spawn([process.execPath, FIXTURE], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PI_CODING_AGENT_DIR: undefined },
		});
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(code).not.toBe(0);
		expect(stderr).toContain("mesh-session: expected the temp root as the first argument");
	});

	it("starts a new session under the temp root and prints its id and transcript file", async () => {
		harness = await IsolatedDaemon.create();
		const { child, lines } = start(harness.dir);

		const ready = await waitFor(() => lines.find(line => line.sessionId), "session fixture", 60_000);

		expect(ready.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(ready.file?.startsWith(path.join(harness.dir, "sessions"))).toBe(true);
		expect(ready.file?.endsWith(".jsonl")).toBe(true);
		expect(await Bun.file(ready.file!).exists()).toBe(true);
		// The seed turn runs before the fixture subscribes, so it is never reported as an input line.
		expect(lines.filter(line => line.user)).toEqual([]);
		expect(child.exitCode).toBeNull();
	});

	it("resumes a named transcript file and keeps its session id", async () => {
		harness = await IsolatedDaemon.create();
		const sessionFile = path.join(harness.dir, "sessions", `${SESSION_ID}.jsonl`);
		await Bun.write(
			sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: SESSION_ID,
				timestamp: new Date(0).toISOString(),
				cwd: harness.dir,
			})}\n`,
		);

		const { lines } = start(harness.dir, sessionFile);
		const ready = await waitFor(() => lines.find(line => line.sessionId), "resumed session fixture", 60_000);

		expect(ready.sessionId).toBe(SESSION_ID);
		expect(path.resolve(ready.file!)).toBe(path.resolve(sessionFile));
		expect(lines.filter(line => line.user)).toEqual([]);
	});
});
