/**
 * A session journaled in a shared store is owned like a file-backed one: other omp processes on the host see it
 * running until its manager closes, which is what stops them writing a second copy of it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";

const launch = Bun.spawn;

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");

/** The ids among `[id]` that a separate omp process sees as held. */
async function heldElsewhere(id: string): Promise<string[]> {
	const child = launch(
		[
			process.execPath,
			"-e",
			`
import { probeSessionLeases } from ${JSON.stringify(STORAGE)};
process.stdout.write(JSON.stringify(probeSessionLeases([process.argv.at(-1)]).held));`,
			id,
		],
		{ env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(`Probe process failed: ${stderr}`);
	return JSON.parse(stdout) as string[];
}

/** A separate omp process that holds `id` until its stdin closes. */
async function holder(id: string) {
	const child = launch(
		[
			process.execPath,
			"-e",
			`
import { tryAcquireSessionLease } from ${JSON.stringify(STORAGE)};
const lease = tryAcquireSessionLease(process.argv.at(-1));
process.stdout.write(lease ? "held" : "refused");
for await (const _ of console) {}
lease?.release();`,
			id,
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not hold ${id}: ${await new Response(child.stderr).text()}`);
	}
	return {
		async [Symbol.asyncDispose]() {
			child.stdin.end();
			await child.exited;
		},
	};
}
describe("session ownership in an indexed store", () => {
	it("shows an open session to other processes as held, and frees it on close", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const manager = SessionManager.create("/cwd", path.resolve("/sessions/claims"), storage);
		manager.appendMessage(assistant("alpha"));
		await manager.flush();
		const id = manager.getSessionId();

		expect(await heldElsewhere(id)).toEqual([id]);
		await manager.close();
		expect(await heldElsewhere(id)).toEqual([]);
	});

	it("continues the newest session no other process is running", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const dir = path.resolve("/sessions/continue");
		const ids: string[] = [];
		for (const text of ["older", "newer"]) {
			const manager = SessionManager.create("/cwd", dir, storage);
			manager.appendMessage(assistant(text));
			await manager.flush();
			ids.push(manager.getSessionId());
			await manager.close();
		}

		await using _running = await holder(ids[1]);
		const continued = await SessionManager.continueRecent("/cwd", dir, storage);
		expect(continued.getSessionId()).toBe(ids[0]);
		await continued.close();
	});
});
