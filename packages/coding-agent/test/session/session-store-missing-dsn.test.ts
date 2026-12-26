import { afterEach, beforeEach, expect, test } from "bun:test";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	resolveSessionStorage,
	setSessionStorageForTesting,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

let originalUrl: string | undefined;
let pinned: SessionStorage | undefined;

beforeEach(() => {
	originalUrl = process.env.SESSIONS_DB_URL;
	// The suite preload pins one process store; keep it so later files in this process still see it.
	pinned = requireResolvedSessionStorage();
	resetSessionStorageForTesting();
});

afterEach(() => {
	if (originalUrl === undefined) delete process.env.SESSIONS_DB_URL;
	else process.env.SESSIONS_DB_URL = originalUrl;
	resetSessionStorageForTesting();
	setSessionStorageForTesting(pinned ?? new FileSessionStorage());
});

for (const declaration of [undefined, "", " \t "]) {
	test(`rejects a missing session store declaration (${JSON.stringify(declaration)})`, async () => {
		if (declaration === undefined) delete process.env.SESSIONS_DB_URL;
		else process.env.SESSIONS_DB_URL = declaration;
		await expect(resolveSessionStorage()).rejects.toThrow(
			"SESSIONS_DB_URL must be set: Neon is the exclusive session transcript location",
		);
	});
}

test("synchronous entry points refuse to run before the store is resolved", () => {
	expect(() => requireResolvedSessionStorage()).toThrow("Session storage is not resolved yet");
});

test("an explicit SQLite declaration remains available to test and SDK callers", async () => {
	process.env.SESSIONS_DB_URL = "sqlite::memory:";
	expect(await resolveSessionStorage()).toBeInstanceOf(SqlSessionStorage);
	delete process.env.SESSIONS_DB_URL;
	await expect(resolveSessionStorage()).rejects.toThrow("Neon is the exclusive session transcript location");
});
