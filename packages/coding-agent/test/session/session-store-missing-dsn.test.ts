import { expect, test } from "bun:test";
import {
	resetSessionStorageForTesting,
	resolveSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

for (const declaration of [undefined, "", " \t "]) {
	test(`rejects a missing session store declaration (${JSON.stringify(declaration)})`, async () => {
		const original = process.env.SESSIONS_DB_URL;
		resetSessionStorageForTesting();
		try {
			if (declaration === undefined) delete process.env.SESSIONS_DB_URL;
			else process.env.SESSIONS_DB_URL = declaration;
			await expect(resolveSessionStorage()).rejects.toThrow(
				"SESSIONS_DB_URL must be set: Neon is the exclusive session transcript location",
			);
		} finally {
			if (original === undefined) delete process.env.SESSIONS_DB_URL;
			else process.env.SESSIONS_DB_URL = original;
			resetSessionStorageForTesting();
		}
	});
}

test("an explicit SQLite declaration remains available to test and SDK callers", async () => {
	const original = process.env.SESSIONS_DB_URL;
	resetSessionStorageForTesting();
	try {
		process.env.SESSIONS_DB_URL = "sqlite::memory:";
		expect(await resolveSessionStorage()).toBeInstanceOf(SqlSessionStorage);
	} finally {
		if (original === undefined) delete process.env.SESSIONS_DB_URL;
		else process.env.SESSIONS_DB_URL = original;
		resetSessionStorageForTesting();
	}
});
