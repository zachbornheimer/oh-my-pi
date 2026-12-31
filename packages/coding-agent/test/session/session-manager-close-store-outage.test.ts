import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** A store whose every data operation rejects while `outage` is set, as a pooler with a cached login failure does. */
async function openOutageStore(message: string) {
	const rows = new Map<string, string>();
	const state = {
		outage: undefined as Error | undefined,
		rejected: 0,
		hold: undefined as (() => Promise<void>) | undefined,
	};
	const guard = async () => {
		if (!state.outage) return;
		state.rejected++;
		throw state.outage;
	};
	const backend: SessionStorageBackend = {
		init: () => Promise.resolve(),
		loadIndex: () => Promise.resolve([]),
		readFull: async path => {
			await guard();
			return rows.get(path) ?? null;
		},
		readSlices: async () => {
			await guard();
			return ["", ""];
		},
		writeFull: async (path, content) => {
			await state.hold?.();
			await guard();
			rows.set(path, content);
		},
		append: async (path, line) => {
			await guard();
			rows.set(path, (rows.get(path) ?? "") + line);
		},
		updateSessionTitle: guard,
		truncate: guard,
		remove: guard,
		move: guard,
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	manager.appendMessage({ role: "user", content: "before the outage", timestamp: 1 });
	await manager.ensureOnDisk();
	await manager.flush();
	const sessionFile = manager.getSessionFile()!;
	const goDown = () => {
		state.outage = new Error(message);
		manager.appendMessage({ role: "user", content: "during the outage", timestamp: 2 });
	};
	return { manager, rows, state, sessionFile, goDown };
}

const LOGIN_REFUSED = "server login has been failing, cached error: out of memory (server_login_retry)";

describe("SessionManager close() during a session store outage", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps retrying until the store accepts the unsaved entries", async () => {
		const { manager, rows, state, sessionFile, goDown } = await openOutageStore(LOGIN_REFUSED);
		let waits = 0;
		spyOn(Bun, "sleep").mockImplementation(async () => {
			if (++waits === 3) state.outage = undefined;
		});
		goDown();

		manager.seal();
		await manager.close();

		expect(rows.get(sessionFile)).toContain("during the outage");
		expect(rows.get(sessionFile)).toContain("before the outage");
	});

	it("gives up after a bounded wait when the store never comes back", async () => {
		const { manager, goDown } = await openOutageStore(LOGIN_REFUSED);
		let waitedMs = 0;
		spyOn(Bun, "sleep").mockImplementation(async ms => {
			waitedMs += ms as number;
		});
		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));
		goDown();

		manager.seal();
		const thrown = await manager.close().then(
			() => undefined,
			(error: Error) => error,
		);

		// Print mode tells lost durability from a crash by this identity.
		expect(observed).toHaveLength(1);
		expect(thrown).toBe(observed[0]!);
		expect(thrown?.message).toContain("server_login_retry");

		expect(waitedMs).toBeGreaterThanOrEqual(60_000);
		expect(waitedMs).toBeLessThanOrEqual(180_000);
	});

	it("throws the failure it reported when only a superseded entry is unsaved", async () => {
		const { manager, state } = await openOutageStore(LOGIN_REFUSED);
		spyOn(Bun, "sleep").mockImplementation(async () => {});
		const observed: Error[] = [];
		manager.onPersistenceError(error => observed.push(error));

		// Park a rewrite in the store, record an entry behind it, then seal: nothing has failed yet.
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		state.hold = () => {
			state.hold = undefined;
			entered.resolve();
			return release.promise;
		};
		const rewrite = manager.rewriteEntries();
		await entered.promise;
		manager.appendMessage({ role: "user", content: "behind the rewrite", timestamp: 2 });
		manager.seal();
		release.resolve();
		await rewrite;
		expect(observed).toEqual([]);
		state.outage = new Error(LOGIN_REFUSED);

		const thrown = await manager.close().then(
			() => undefined,
			(error: Error) => error,
		);

		expect(observed).toHaveLength(1);
		expect(thrown).toBe(observed[0]!);
	});
	it("fails at once on an error that waiting cannot fix", async () => {
		const { manager, goDown } = await openOutageStore('permission denied for table "omp_session_files"');
		const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {});
		goDown();

		manager.seal();
		await expect(manager.close()).rejects.toThrow("permission denied");

		expect(sleep).not.toHaveBeenCalled();
	});
});
