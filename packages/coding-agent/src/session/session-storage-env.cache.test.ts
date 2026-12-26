import { afterEach, expect, test } from "bun:test";
import { resolveSessionStorage, resetSessionStorageForTesting } from "./session-storage-env";

const original = process.env.SESSIONS_DB_URL;
afterEach(() => {
	if (original === undefined) delete process.env.SESSIONS_DB_URL;
	else process.env.SESSIONS_DB_URL = original;
	resetSessionStorageForTesting();
});

test("concurrent resolutions share the creation promise and validate declarations before cache reuse", async () => {
	resetSessionStorageForTesting();
	process.env.SESSIONS_DB_URL = "sqlite::memory:";
	const creation = resolveSessionStorage();
	expect(resolveSessionStorage()).toBe(creation);
	await creation;
	process.env.SESSIONS_DB_URL = " ";
	await expect(resolveSessionStorage()).rejects.toThrow("SESSIONS_DB_URL must be set");
	process.env.SESSIONS_DB_URL = "sqlite::memory:";
	expect(resolveSessionStorage()).toBe(creation);
});
