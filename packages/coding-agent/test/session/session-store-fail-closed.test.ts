import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	resolveSessionStorage,
	SessionStoreUnreachableError,
	setSessionStorageForTesting,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

/** The variable the CLI reads to declare the machine's session store. */
const DECLARED_ENV = "SESSIONS_DB_URL";
const TABLE_ENV = "SESSIONS_DB_TABLE";

/**
 * A declared store nothing listens on: port 1 refuses immediately, so the test
 * spends the bounded retries and no real connection wait.
 */
const UNREACHABLE_STORE = "postgres://omp:sup3rsecret@127.0.0.1:1/omp_store";
/** A declared store that resolves, so the storage selection itself can be observed. */
const REACHABLE_STORE = "sqlite::memory:";

const touched = [DECLARED_ENV, TABLE_ENV];
let ambient: Map<string, string | undefined>;
let pinned: SessionStorage;

describe("session store resolution fails closed", () => {
	beforeEach(() => {
		ambient = new Map(touched.map(name => [name, process.env[name]]));
		// The suite preload pins one process store; keep it so later files in this process still see it.
		pinned = requireResolvedSessionStorage();
		for (const name of touched) delete process.env[name];
		// The retry backoff is real in production; a test must not sleep it.
		resetSessionStorageForTesting({ sleep: async () => {} });
	});

	afterEach(() => {
		for (const [name, value] of ambient) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetSessionStorageForTesting();
		setSessionStorageForTesting(pinned);
	});

	it("aborts when the declared store cannot be reached", async () => {
		process.env[DECLARED_ENV] = UNREACHABLE_STORE;
		await expect(resolveSessionStorage()).rejects.toBeInstanceOf(SessionStoreUnreachableError);
	});

	it("never hands back a local store in place of the declared one", async () => {
		process.env[DECLARED_ENV] = UNREACHABLE_STORE;
		const storage = await resolveSessionStorage().catch(() => undefined);
		expect(storage).toBeUndefined();
	});

	it("names the declared store and the variable, but not the credential", async () => {
		process.env[DECLARED_ENV] = UNREACHABLE_STORE;
		const error = (await resolveSessionStorage().catch(reason => reason)) as Error;
		expect(error).toBeInstanceOf(SessionStoreUnreachableError);
		expect(error.message).toContain(DECLARED_ENV);
		expect(error.message).toContain("127.0.0.1:1");
		expect(error.message).toContain("local files");
		expect(error.message).not.toContain("sup3rsecret");
	});

	it("resolves the declared store when it is reachable", async () => {
		process.env[DECLARED_ENV] = REACHABLE_STORE;
		const storage = await resolveSessionStorage();
		expect(storage).toBeInstanceOf(SqlSessionStorage);
		expect(storage).not.toBeInstanceOf(FileSessionStorage);
	});

	it("forgets a failed creation, so a repaired declaration connects afresh", async () => {
		process.env[DECLARED_ENV] = UNREACHABLE_STORE;
		await expect(resolveSessionStorage()).rejects.toBeInstanceOf(SessionStoreUnreachableError);
		process.env[DECLARED_ENV] = REACHABLE_STORE;
		await expect(resolveSessionStorage()).resolves.toBeInstanceOf(SqlSessionStorage);
	});
});
