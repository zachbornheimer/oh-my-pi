/**
 * Characterization of the session-store connect policy through its public
 * entrypoint: an unreachable store spends exactly the documented bounded waits
 * and then fails closed, and a client the driver refuses to construct fails
 * closed without waiting out a wake-up that cannot happen.
 */
import { afterEach, expect, test } from "bun:test";
import {
	resetSessionStorageForTesting,
	resolveSessionStorage,
	SessionStoreUnreachableError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";

const URL_ENV = "SESSIONS_DB_URL";
const originalUrl = process.env[URL_ENV];

afterEach(() => {
	if (originalUrl === undefined) delete process.env[URL_ENV];
	else process.env[URL_ENV] = originalUrl;
	resetSessionStorageForTesting();
});

function recordSleeps(): number[] {
	const slept: number[] = [];
	resetSessionStorageForTesting({
		sleep: async ms => {
			slept.push(ms);
		},
	});
	return slept;
}

test("a store that never answers spends the two documented waits, then fails closed", async () => {
	process.env[URL_ENV] = "ftp://example.invalid/sessions";
	const slept = recordSleeps();

	const refusal = await resolveSessionStorage().catch((error: unknown) => error);

	expect(refusal).toBeInstanceOf(SessionStoreUnreachableError);
	expect(slept).toEqual([250, 1000]);
});

test("a client the driver refuses to construct fails closed without a wait", async () => {
	process.env[URL_ENV] = "op://Personal/omp-session-db-url/credential";
	const slept = recordSleeps();

	const refusal = await resolveSessionStorage().catch((error: unknown) => error);

	expect(refusal).toBeInstanceOf(SessionStoreUnreachableError);
	expect(slept).toEqual([]);
});
