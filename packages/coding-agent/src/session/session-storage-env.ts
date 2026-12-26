/**
 * Process-wide session storage selection. `SESSIONS_DB_URL` is required; an
 * unreachable declared store rejects with {@link SessionStoreUnreachableError}
 * and never degrades to local files.
 */
import { parseSessionPathPrefixAlias, type SessionPathPrefixAlias } from "./session-path-alias";
import { openDeclaredSessionStore, type SessionStoreConnectDeps } from "./session-store-connect";
import type { SessionStorage } from "./session-storage";
import { type SQL_POOL_OPTIONS, sqlPoolOptions } from "./sql-pool-options";
import type { SqlSessionStorage } from "./sql-session-storage";

export { sqlPoolOptions } from "./sql-pool-options";
export { SessionStoreUnreachableError } from "./session-store-unreachable";

/** Required connection URL of the machine's session transcript store. */
export const SESSIONS_DB_URL_ENV = "SESSIONS_DB_URL";
/** Overrides the SQL session table name (default: `omp_session_files`). */
const SESSIONS_DB_TABLE_ENV = "SESSIONS_DB_TABLE";
/**
 * `"<localPrefix>=<storagePrefix>"` (first `=` separates the sides), e.g.
 * `/home/<user>=/Users/<user>`: a machine mirroring the canonical
 * machine's directory layout under a different home prefix reads and writes
 * the same SQL session rows. Only read when `SESSIONS_DB_URL` is set.
 */
const SESSION_PATH_PREFIX_ALIAS_ENV = "OMP_SESSION_PATH_PREFIX_ALIAS";

const MISSING_URL_MESSAGE =
	`${SESSIONS_DB_URL_ENV} must be set: Neon is the exclusive session transcript location. ` +
	`Set ${SESSIONS_DB_URL_ENV} to the Neon connection URL before running sessions; ` +
	`local-only session transcripts are a defect. Tests and SDK callers may explicitly use sqlite::memory:.`;
/** Everything one process needs to open its declared store, read in one place. */
export interface SessionStoreDeclaration {
	/** The environment variable naming the store, quoted in a failure. */
	readonly envVar: string;
	readonly url: string;
	readonly table: string | undefined;
	readonly pathAlias: SessionPathPrefixAlias | undefined;
	readonly pool: Partial<typeof SQL_POOL_OPTIONS>;
}

/**
 * Reads `SESSIONS_DB_URL`, its table override and the path alias into one
 * declaration. A missing or blank URL rejects with the exclusive-store
 * contract, and a malformed alias fails here so every caller sees the same
 * error instead of keying rows under the wrong prefix.
 */
export function readSessionStoreDeclaration(env: NodeJS.ProcessEnv = process.env): SessionStoreDeclaration {
	const url = env[SESSIONS_DB_URL_ENV]?.trim();
	if (!url) throw new Error(MISSING_URL_MESSAGE);
	const table = env[SESSIONS_DB_TABLE_ENV]?.trim() || undefined;
	const pathAlias = parseSessionPathPrefixAlias(env[SESSION_PATH_PREFIX_ALIAS_ENV]);
	return { envVar: SESSIONS_DB_URL_ENV, url, table, pathAlias, pool: sqlPoolOptions(url) };
}

let sharedStore: Promise<SqlSessionStorage> | undefined;
/** Test-only backoff wait; undefined in production. */
let testSleep: SessionStoreConnectDeps["sleep"];

/**
 * The process-wide session storage: one shared `SqlSessionStorage` for the
 * required `SESSIONS_DB_URL`. Concurrent callers share one in-flight opening;
 * a failed opening rejects every caller and is forgotten so the next caller
 * reconnects. It never falls back to `FileSessionStorage`.
 */
export function resolveSessionStorage(deps: SessionStoreConnectDeps = {}): Promise<SessionStorage> {
	let declaration: SessionStoreDeclaration;
	// Read on every call so a bad declaration is reported even while a store is cached.
	try {
		declaration = readSessionStoreDeclaration();
	} catch (error) {
		return Promise.reject(error);
	}
	if (sharedStore) return sharedStore;
	const creation = openDeclaredSessionStore(declaration, { sleep: testSleep, ...deps });
	sharedStore = creation;
	void creation.catch(() => {
		if (sharedStore === creation) sharedStore = undefined;
	});
	return creation;
}

/** Reset cached process-wide storage for tests; `sleep` replaces the real backoff wait. */
export function resetSessionStorageForTesting(options?: { sleep?: (ms: number) => Promise<void> }): void {
	sharedStore = undefined;
	testSleep = options?.sleep;
}
