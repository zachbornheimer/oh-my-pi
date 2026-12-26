/**
 * Process-wide session storage selection for the CLI, and the fail-closed
 * guard that keeps a declared store from silently degrading to local files.
 *
 * `SESSIONS_DB_URL` must be set: Neon is the exclusive session transcript
 * location. Every session-bearing call site resolves through it, so one process
 * uses a single warmed index and publish queue. Tests and SDK callers can opt
 * into embedded storage by explicitly declaring a SQLite URL.
 *
<<<<<<< HEAD
=======
 * `OMP_SESSION_PATH_PREFIX_ALIAS` (`"<localPrefix>=<storagePrefix>"`) rewrites
 * that store's row keys between this machine's home prefix and the canonical
 * one, so a machine mirroring the same layout under a different absolute root
 * shares rows; unset changes nothing.
 *
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
 * A declared store that cannot be reached is an error, not a downgrade: a
 * machine that meant to share its sessions with every other arm must not keep
 * writing them to its own disk where nothing else can read them. Resolution
 * therefore rejects every caller with {@link SessionStoreUnreachableError}
 * instead of handing back a `FileSessionStorage`.
 */
import { SQL } from "bun";
<<<<<<< HEAD
=======
import { parseSessionPathPrefixAlias } from "./session-path-alias";
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
import type { SessionStorage } from "./session-storage";
import { SqlSessionStorage } from "./sql-session-storage";

/** Required connection URL of the machine's session transcript store. */
export const SESSIONS_DB_URL_ENV = "SESSIONS_DB_URL";
/** Overrides the SQL session table name (default: `omp_session_files`). */
const SESSIONS_DB_TABLE_ENV = "SESSIONS_DB_TABLE";
<<<<<<< HEAD
=======
/**
 * `"<localPrefix>=<storagePrefix>"` (first `=` separates the sides), e.g.
 * `/home/<user>=/Users/<user>`: a machine mirroring the canonical
 * machine's directory layout under a different home prefix reads and writes
 * the same SQL session rows. Only read when `SESSIONS_DB_URL` is set.
 */
const SESSION_PATH_PREFIX_ALIAS_ENV = "OMP_SESSION_PATH_PREFIX_ALIAS";
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f

/**
 * Waits between connection attempts of one {@link resolveSessionStorage} call.
 * Covers a serverless database compute waking from scale-to-zero and a pooler
 * that briefly rejects new connections; a database still unreachable after the
 * last wait fails the caller. Bounded so a dead database costs a caller
 * ~1.3 s, not a hang.
 */
const SQL_CONNECT_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

/**
 * Server-database pool bounds. One omp process needs a couple of connections at
 * most, and a pool that keeps `idleTimeout: 0` holds every one of them open for
 * the process lifetime — with a dozen concurrent omp processes that exhausts a
 * pooler's connection budget. Idle connections close after 5 s and reopen on
 * demand; a connect attempt gives up after 15 s.
 */
const SQL_POOL_OPTIONS: { max: number; idleTimeout: number; connectionTimeout: number } = {
	max: 2,
	idleTimeout: 5,
	connectionTimeout: 15,
};

/** Schemes whose SQL server accepts several connections at once, so the pool is worth bounding. */
const SERVER_SQL_SCHEMES: Record<string, true> = {
	"postgres:": true,
	"postgresql:": true,
	"mysql:": true,
	"mariadb:": true,
};

/** Pool bounds for server databases; an embedded SQLite file has no connection pool to bound. */
export function sqlPoolOptions(url: string): Partial<typeof SQL_POOL_OPTIONS> {
	try {
		const { protocol } = new URL(url);
		return Object.hasOwn(SERVER_SQL_SCHEMES, protocol.toLowerCase()) ? SQL_POOL_OPTIONS : {};
	} catch {
		return {};
	}
}

/**
 * The declared session store could not be reached, so the caller must abort: a
 * session written now would land on local disk while every other arm reads the
 * shared store, which is exactly the divergence this guard exists to stop.
 */
export class SessionStoreUnreachableError extends Error {
	/** The environment variable naming the store. */
	readonly envVar: string;
	/** `protocol//host/path` of the declared store; credentials are never included. */
	readonly target: string;

	constructor(envVar: string, url: string, cause: unknown) {
		const target = describeStoreTarget(url);
		const reason = redactCredentials(url, cause instanceof Error ? cause.message : String(cause));
		super(
			`Session store unreachable: ${envVar} names ${target}, which could not be reached (${reason}). ` +
				`Refusing to continue — sessions would be written to local files instead of the declared store. ` +
				`Fix ${envVar} to point to the reachable Neon session transcript store.`,
			{ cause },
		);
		this.name = "SessionStoreUnreachableError";
		this.envVar = envVar;
		this.target = target;
	}
}

/**
 * The declared store's address with credentials removed: scheme, host, port and
 * path are enough to tell an operator which store failed, and a connection URL
 * carries a password this message should not reach a log or a terminal.
 */
function describeStoreTarget(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return "<unparseable connection URL>";
	}
}

/**
 * A driver's own error text can quote the connection string it was handed, so
 * every occurrence of the URL or its password is replaced before the reason
 * reaches a message an operator may print, paste or log.
 */
function redactCredentials(url: string, reason: string): string {
	let redacted = reason.split(url).join("<connection URL>");
	try {
		const { password } = new URL(url);
		if (password) redacted = redacted.split(password).join("***");
	} catch {
		// An unparseable URL has no parsed password to strip; the whole-string
		// replacement above already covers the literal the caller passed.
	}
	return redacted;
}

let sqlStorage: Promise<SqlSessionStorage> | undefined;
<<<<<<< HEAD
let resolvedStorage: SqlSessionStorage | undefined;
=======
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
let sleep: (ms: number) => Promise<void> = ms => Bun.sleep(ms);

/**
 * The process-wide session storage: a shared `SqlSessionStorage` selected by
 * the required `SESSIONS_DB_URL` declaration.
 *
 * The SQL instance and its client are created once per process — two storages
 * over the same rows would race through separate pools — and concurrent callers
 * share one in-flight creation. A creation that still fails after the bounded
 * retries (an unreachable host, a rotated password, a non-SQL URL) rejects
 * every caller with {@link SessionStoreUnreachableError}; the failed creation is
 * then forgotten, so the next caller connects afresh instead of inheriting a
 * stale connection or credential failure for the rest of the process. The
 * process never receives a `FileSessionStorage` in its place: a declared store
 * that is down fails the operation, it does not move the sessions.
 */
export function resolveSessionStorage(): Promise<SessionStorage> {
	const url = process.env[SESSIONS_DB_URL_ENV]?.trim();
	if (!url) {
		return Promise.reject(
			new Error(
				`${SESSIONS_DB_URL_ENV} must be set: Neon is the exclusive session transcript location. ` +
					`Set ${SESSIONS_DB_URL_ENV} to the Neon connection URL before running sessions; ` +
					`local-only session transcripts are a defect. Tests and SDK callers may explicitly use sqlite::memory:.`,
			),
		);
	}
	if (sqlStorage) return sqlStorage;
	const creation = createSqlSessionStorage(url);
	sqlStorage = creation;
<<<<<<< HEAD
	creation.then(
		storage => {
			if (sqlStorage === creation) resolvedStorage = storage;
		},
		() => {
			if (sqlStorage === creation) sqlStorage = undefined;
		},
	);
	return creation;
}

/**
 * The process-wide storage for the synchronous `SessionManager` entry points, which cannot await a
 * connection. {@link resolveSessionStorage} must have settled first (every CLI, SDK and task entry point
 * awaits it before building a manager); a caller that skipped it gets an error naming the missing step,
 * never a local-file store: Neon is the exclusive session transcript location.
 */
export function requireResolvedSessionStorage(): SessionStorage {
	if (resolvedStorage) return resolvedStorage;
	throw new Error(
		"Session storage is not resolved yet: await resolveSessionStorage() (SESSIONS_DB_URL) before creating a SessionManager, " +
			"or pass a storage explicitly. Local-only session transcripts are a defect.",
	);
}

async function createSqlSessionStorage(url: string): Promise<SqlSessionStorage> {
	const table = process.env[SESSIONS_DB_TABLE_ENV]?.trim() || undefined;
=======
	creation.catch(() => {
		if (sqlStorage === creation) sqlStorage = undefined;
	});
	return creation;
}

async function createSqlSessionStorage(url: string): Promise<SqlSessionStorage> {
	const table = process.env[SESSIONS_DB_TABLE_ENV]?.trim() || undefined;
	// Parsed before the client exists so a malformed alias fails every caller
	// with the same error instead of keying rows under the wrong prefix.
	const pathAlias = parseSessionPathPrefixAlias(process.env[SESSION_PATH_PREFIX_ALIAS_ENV]);
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
	for (let attempt = 0; ; attempt++) {
		let client: SQL;
		try {
			client = new SQL(url, sqlPoolOptions(url));
		} catch (error) {
			throw new SessionStoreUnreachableError(SESSIONS_DB_URL_ENV, url, error);
		}
		try {
<<<<<<< HEAD
			return await SqlSessionStorage.create({ client, table });
=======
			return await SqlSessionStorage.create({ client, table, pathAlias });
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
		} catch (error) {
			// A failed client never serves a caller; release its pool.
			await client.close().catch(() => undefined);
			const delay = SQL_CONNECT_RETRY_DELAYS_MS[attempt];
			if (delay === undefined) throw new SessionStoreUnreachableError(SESSIONS_DB_URL_ENV, url, error);
			await sleep(delay);
		}
	}
}

<<<<<<< HEAD
/**
 * Test seam: make `storage` the process-wide store for both {@link resolveSessionStorage} and
 * {@link requireResolvedSessionStorage}. Only test preloads call this, to pin a file-backed store for suites
 * that assert on-disk transcript behaviour; production resolves the declared Neon store.
 */
export function setSessionStorageForTesting(storage: SessionStorage): void {
	resolvedStorage = storage as SqlSessionStorage;
	sqlStorage = Promise.resolve(storage as SqlSessionStorage);
}

/** Reset cached process-wide storage for tests; `sleep` replaces the real backoff wait. */
export function resetSessionStorageForTesting(options?: { sleep?: (ms: number) => Promise<void> }): void {
	sqlStorage = undefined;
	resolvedStorage = undefined;
=======
/** Reset cached process-wide storage for tests; `sleep` replaces the real backoff wait. */
export function resetSessionStorageForTesting(options?: { sleep?: (ms: number) => Promise<void> }): void {
	sqlStorage = undefined;
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
	sleep = options?.sleep ?? (ms => Bun.sleep(ms));
}
