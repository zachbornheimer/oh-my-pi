import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { daemonClient } from "../../src/daemon/client";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { injectIntoRunningSession } from "../../src/irc/inject";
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
const running: Bun.Subprocess[] = [];

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	for (const child of running.splice(0)) {
		child.kill();
		await child.exited;
	}
	await harness.dispose();
});

function childEnv(): Record<string, string | undefined> {
	// A person's shell: no OMPCODE, so injected prompts are the user's.
	return { ...process.env, PI_CODING_AGENT_DIR: harness.dir, PI_NO_TITLE: "1", OMPCODE: undefined };
}

async function start(
	resume?: string,
	env: Record<string, string> = {},
): Promise<{ lines: Line[]; sessionId: string; file: string }> {
	const child = Bun.spawn([process.execPath, FIXTURE, harness.dir, ...(resume ? [resume] : [])], {
		env: { ...childEnv(), ...env },
		stdout: "pipe",
		stderr: "inherit",
	});
	running.push(child);
	const lines: Line[] = [];
	const read = lineReader(line => lines.push(line as Line));
	void (async () => {
		for await (const chunk of child.stdout) read(chunk);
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

async function inject(selector: string, body: string): Promise<{ code: number; out: string; err: string }> {
	const child = Bun.spawn([process.execPath, CLI, "--resume", selector, "--inject", body], {
		cwd: harness.dir,
		env: childEnv(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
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
		expect(original.lines.filter(line => line.user)).toEqual([{ user: "capture is ready", attribution: "user" }]);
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
			expect(instance.lines.filter(line => line.user)).toEqual([{ user: "both of you", attribution: "user" }]);
		}
		expect(unrelated.lines.filter(line => line.user)).toEqual([]);
		expect(await transcripts()).toEqual(before);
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
		expect(await injectIntoRunningSession("01900000-0000-7000-8000-000000000000", "hello")).toBeUndefined();
	});
});
