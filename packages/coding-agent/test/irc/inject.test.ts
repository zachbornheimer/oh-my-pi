import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { text } from "node:stream/consumers";
import { restartArgv } from "../../src/cli/flag-tables";
import { daemonClient } from "../../src/daemon/client";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { injectAttribution, injectIntoRunningSession } from "../../src/irc/inject";
import { AGENT_MESH_KIND, AGENT_MESH_ROOM_KEY, lineReader, type MeshDown } from "../../src/irc/mesh-protocol";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(120_000);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "mesh-session.ts");
const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

interface Line {
	sessionId?: string;
	file?: string;
	user?: string;
	attribution?: string;
}

let harness: IsolatedDaemon;
const running: ChildProcess[] = [];

/** Kill a child and wait until it is gone. */
async function stop(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const gone = once(child, "exit");
	child.kill();
	await gone;
}

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	for (const child of running.splice(0)) await stop(child);
	await harness.dispose();
});

function childEnv(): Record<string, string | undefined> {
	// No terminal on stdin, so injected prompts are an agent's.
	return { ...process.env, PI_CODING_AGENT_DIR: harness.dir, PI_NO_TITLE: "1", OMPCODE: undefined };
}

async function start(
	resume?: string,
	env: Record<string, string> = {},
): Promise<{ lines: Line[]; sessionId: string; file: string }> {
	const child = fork(FIXTURE, [harness.dir, ...(resume ? [resume] : [])], {
		env: { ...childEnv(), ...env },
		stdio: ["ignore", "pipe", "inherit", "ipc"],
	});
	running.push(child);
	const lines: Line[] = [];
	const read = lineReader(line => lines.push(line as Line));
	void (async () => {
		for await (const chunk of child.stdout!) read(chunk);
	})();
	const ready = await waitFor(() => lines.find(line => line.sessionId), "session fixture", 60_000);
	return { lines, sessionId: ready.sessionId!, file: ready.file! };
}

/** Wait until the mesh lists `count` instances that published a session. */
async function joined(count: number): Promise<void> {
	const client = await daemonClient();
	const opened = await client.open({
		kind: AGENT_MESH_KIND,
		scope: GLOBAL_SCOPE,
		key: AGENT_MESH_ROOM_KEY,
		label: "agent mesh",
	});
	const tunnel = await client.attach(opened.unit.id);
	const peers = new Set<number>();
	tunnel.start(
		lineReader(message => {
			const down = message as MeshDown;
			if (down.t === "roster") for (const peer of down.peers) peers.add(peer.pid);
			if (down.t === "peer") peers.add(down.peer.pid);
		}),
		() => {},
	);
	await waitFor(() => peers.size >= count, `${count} mesh instances`);
	tunnel.close();
	if (opened.lease) await client.release(opened.lease);
}

async function inject(
	selector: string,
	body: string,
	{ flags = [] as string[], piped = undefined as string | undefined } = {},
): Promise<{ code: number; out: string; err: string }> {
	const sessions = path.join(harness.dir, "sessions");
	const args = ["--session-dir", sessions, "--resume", selector, "--inject", ...flags, body];
	const child = fork(CLI, args, { cwd: harness.dir, env: childEnv(), stdio: ["pipe", "pipe", "pipe", "ipc"] });
	child.stdin!.end(piped);
	const [out, err, [code]] = await Promise.all([text(child.stdout!), text(child.stderr!), once(child, "close")]);
	return { code, out, err };
}

async function transcripts(): Promise<string[]> {
	const names = await fs.readdir(path.join(harness.dir, "sessions"));
	return names.filter(name => name.endsWith(".jsonl")).sort();
}

describe("--inject", () => {
	test("reaches the one process running the session and opens no other", async () => {
		const original = await start();
		await joined(1);
		const before = await transcripts();

		const result = await inject(original.sessionId, "capture is ready");

		expect(result).toMatchObject({ code: 0, err: "" });
		await waitFor(() => original.lines.find(line => line.user), "injected prompt");
		expect(original.lines.filter(line => line.user)).toEqual([{ user: "capture is ready", attribution: "agent" }]);
		expect(await transcripts()).toEqual(before);
	});

	test("reaches every copy of the session, and nothing else", async () => {
		const original = await start();
		const copy = await start(original.file);
		const unrelated = await start();
		expect(copy.sessionId).not.toBe(original.sessionId);
		await joined(3);
		const before = await transcripts();

		const result = await inject(original.file, "both of you");

		expect(result).toMatchObject({ code: 0, err: "" });
		for (const instance of [original, copy]) {
			await waitFor(() => instance.lines.find(line => line.user), "injected prompt");
			expect(instance.lines.filter(line => line.user)).toEqual([{ user: "both of you", attribution: "agent" }]);
		}
		expect(unrelated.lines.filter(line => line.user)).toEqual([]);
		expect(await transcripts()).toEqual(before);
	});

	test("reaches a copy of a copy after the middle one closed", async () => {
		const original = await start();
		const middle = await start(original.file);
		const leaf = await start(middle.file);
		await joined(3);
		const closed = running[1]!;
		await stop(closed);

		const result = await inject(original.sessionId, "still there");

		expect(result).toMatchObject({ code: 0, err: "" });
		for (const instance of [original, leaf]) {
			await waitFor(() => instance.lines.find(line => line.user), "injected prompt");
		}
	});

	test("delivers to the copies it can reach and reports the one it cannot", async () => {
		const original = await start();
		const offline = await start(original.file, { MESH_SESSION_OFFLINE: "1" });
		await joined(1);

		const result = await inject(original.sessionId, "partial");

		expect(result.code).toBe(1);
		expect(result.err).toContain(offline.sessionId);
		await waitFor(() => original.lines.find(line => line.user), "injected prompt");
	});

	test("reaches the process when --resume names its transcript path", async () => {
		const original = await start();
		await joined(1);

		const result = await inject(original.file, "by path");

		expect(result).toMatchObject({ code: 0, err: "" });
		await waitFor(() => original.lines.find(line => line.user), "injected prompt");
	});

	test("reaches the process when the named transcript is not on this disk", async () => {
		const original = await start();
		await joined(1);
		const before = await transcripts();

		const result = await inject(path.join(harness.dir, "elsewhere", path.basename(original.file)), "by remote path");

		expect(result).toMatchObject({ code: 0, err: "" });
		await waitFor(() => original.lines.find(line => line.user), "injected prompt");
		expect(await transcripts()).toEqual(before);
	});

	test("reports a prompt the session could not run as not delivered", async () => {
		const original = await start(undefined, { MESH_SESSION_NO_KEY: "1" });
		await joined(1);

		const result = await inject(original.sessionId, "into the void");

		expect(result.code).toBe(1);
		expect(result.out).toBe("");
		expect(result.err).toContain("No API key");
	});

	test("sends piped input with the prompt, and nothing when a flag is mistyped", async () => {
		const original = await start();
		await joined(1);

		const typo = await inject(original.sessionId, "fix it", { flags: ["--modle", "opus"] });
		expect(typo.code).toBe(2);
		const result = await inject(original.sessionId, "explain", { piped: "the log" });

		expect(result).toMatchObject({ code: 0, err: "" });
		await waitFor(() => original.lines.find(line => line.user), "injected prompt");
		expect(original.lines.filter(line => line.user).map(line => line.user)).toEqual(["the log\nexplain"]);
	});

	test("is not repeated by a relaunch of the session it resumed", () => {
		expect(restartArgv(["--inject", "--resume", "abc", "hello"])).not.toContain("--inject");
	});

	test("speaks as the user only from a person's terminal", () => {
		expect(injectAttribution({}, true)).toBe("user");
		expect(injectAttribution({}, false)).toBe("agent");
		expect(injectAttribution({ OMPCODE: "1" }, true)).toBe("agent");
		expect(injectAttribution({ CLAUDECODE: "1" }, true)).toBe("agent");
	});

	test("refuses to open a second copy of a session it cannot reach", async () => {
		const offline = await start(undefined, { MESH_SESSION_OFFLINE: "1" });
		const before = await transcripts();

		const result = await inject(offline.sessionId, "anyone there");

		expect(result.code).toBe(1);
		expect(result.err).toContain("running but not on the agent mesh");
		expect(await transcripts()).toEqual(before);
	});

	test("leaves a session nothing runs to the normal resume", async () => {
		const request = { selector: "01900000-0000-7000-8000-000000000000", body: async () => "hello" };
		expect(await injectIntoRunningSession(request)).toBeUndefined();
	});
});
