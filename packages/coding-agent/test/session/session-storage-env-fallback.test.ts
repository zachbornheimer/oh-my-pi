/**
 * Regression tests for process-wide session storage selection when
 * `SESSIONS_DB_URL` holds a non-SQL connection URL — e.g. an unresolved
 * 1Password `op://` secret reference pushed into a machine's agent env
 * (seen on backend.ai 2026-11-02): `Bun.SQL` rejects such a URL at client
 * construction. A declared store that cannot be reached fails every caller
 * with {@link SessionStoreUnreachableError} rather than quietly handing back
 * local file storage, so a broken declaration is never masked; only an unset
 * `SESSIONS_DB_URL` selects file storage.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	resetSessionStorageForTesting,
	resolveSessionStorage,
	SessionStoreUnreachableError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const savedUrl = process.env.SESSIONS_DB_URL;
const savedAlias = process.env.OMP_SESSION_PATH_PREFIX_ALIAS;

afterEach(() => {
	if (savedUrl === undefined) delete process.env.SESSIONS_DB_URL;
	else process.env.SESSIONS_DB_URL = savedUrl;
	if (savedAlias === undefined) delete process.env.OMP_SESSION_PATH_PREFIX_ALIAS;
	else process.env.OMP_SESSION_PATH_PREFIX_ALIAS = savedAlias;
	resetSessionStorageForTesting();
});

describe("resolveSessionStorage with a non-SQL SESSIONS_DB_URL", () => {
	it("fails closed when the URL is an unresolved op:// secret reference", async () => {
		process.env.SESSIONS_DB_URL = "op://Personal/omp-session-db-url/credential";
		// The backoff is real in production; a test must not sleep it.
		resetSessionStorageForTesting({ sleep: async () => {} });
		await expect(resolveSessionStorage()).rejects.toBeInstanceOf(SessionStoreUnreachableError);
	});

	it("fails closed for any unsupported URL protocol", async () => {
		process.env.SESSIONS_DB_URL = "ftp://example.invalid/sessions";
		resetSessionStorageForTesting({ sleep: async () => {} });
		await expect(resolveSessionStorage()).rejects.toBeInstanceOf(SessionStoreUnreachableError);
	});

	it("keeps file storage when SESSIONS_DB_URL is unset", async () => {
		delete process.env.SESSIONS_DB_URL;
		resetSessionStorageForTesting();
		expect(await resolveSessionStorage()).toBeInstanceOf(FileSessionStorage);
	});
});
