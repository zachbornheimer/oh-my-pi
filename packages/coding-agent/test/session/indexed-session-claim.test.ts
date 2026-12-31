/**
 * A session journaled in a shared store is owned like a file-backed one: other omp processes on the host see it
 * running until its manager closes, which is what stops them writing a second copy of it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";

/** The ids among `[id]` the daemon reports as held, asked over a connection of its own like another omp. */
async function heldElsewhere(id: string): Promise<string[]> {
	const daemon = await daemonClient();
	const [held] = await daemon.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids: [id] });
	return held ? [id] : [];
}

/** Holds `id` from that other connection until disposed. */
async function holder(id: string) {
	const daemon = await daemonClient();
	const params = { profile: getSessionsDir(), key: `session:${id}` };
	if (!(await daemon.call<boolean>(SESSION_LEASES_KIND, "claim", params))) throw new Error(`Could not hold ${id}`);
	return {
		async [Symbol.asyncDispose]() {
			await daemon.call(SESSION_LEASES_KIND, "release", params);
		},
	};
}
/** An in-memory store whose writes wait on {@link gate} once it is set. */
async function gatedStorage() {
	const client = new SQL("sqlite::memory:");
	const control: { gate?: Promise<void> } = {};
	const run = async (on: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
		if (/^\s*(INSERT|UPDATE|DELETE)/.test(query)) await control.gate;
		return on.unsafe(query, values);
	};
	const storage = await SqlSessionStorage.create({
		client: {
			options: client.options,
			unsafe: (query, values) => run(client, query, values),
			transaction: callback =>
				client.transaction(tx => callback({ unsafe: (query, values) => run(tx, query, values) })),
		},
	});
	return { storage, control };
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

	it("stays held until the queued writes of a closing session reach the store", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { storage, control } = await gatedStorage();
		const manager = SessionManager.create("/cwd", path.resolve("/sessions/closing"), storage);
		manager.appendMessage(assistant("alpha"));
		await manager.flush();
		await storage.drain();
		const id = manager.getSessionId();

		const gate = Promise.withResolvers<void>();
		control.gate = gate.promise;
		manager.appendMessage(assistant("beta"));
		const closing = manager.close();
		try {
			expect(await heldElsewhere(id)).toEqual([id]);
		} finally {
			gate.resolve();
			await closing;
		}
		expect(await heldElsewhere(id)).toEqual([]);
	});

	it("is freed by a close that finds a rewrite still queued", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const manager = SessionManager.create("/cwd", path.resolve("/sessions/rewrite"), storage);
		manager.appendMessage(assistant("alpha"));
		await manager.flush();
		const id = manager.getSessionId();

		const rewrite = manager.rewriteEntries();
		await manager.close();
		await rewrite;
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
