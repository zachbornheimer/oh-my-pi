/**
 * The Postgres client the `archive` backend reads. It shares the connection string omp already
 * uses for its session store (`SESSIONS_DB_URL`, else the file the shell profile writes it to),
 * so the archive needs no second credential and no new dependency: `Bun.SQL` speaks Postgres.
 *
 * The client is opened lazily and never throws at construction: a missing or unusable store is a
 * backend that reports `error` in `status()` and answers every query as empty, never an agent that
 * fails to start.
 */

/** The session store's connection string: the environment, else the file a dev-env shell writes. */
import { readFileSync } from "node:fs";

export const ARCHIVE_DSN_FILE = "~/.config/dev-env/runtime/omp-session-db-url";

/**
 * Pool bounds for the archive's `Bun.SQL`. Its defaults (`max: 10`, `idleTimeout: 0`) hold ten sockets
 * open for the life of the process once recall and retain fan out in parallel; two connections are
 * enough, and idle ones close after 5 seconds and reopen on the next query.
 */
export const ARCHIVE_POOL_OPTIONS = { max: 2, idleTimeout: 5, connectionTimeout: 15 } as const;

/**
 * Server-side `statement_timeout` of one archive statement. The store's own default is 0, and a caller that stops
 * waiting cancels nothing, so without it an abandoned read runs for minutes. It is the longest client deadline on this
 * client (`SESSION_DEADLINE_MS` of session recall).
 */
export const ARCHIVE_STATEMENT_LIMIT_MS = 25_000;
/** The limit of the background reads that list or load whole transcripts and every embedded fact. */
export const ARCHIVE_MAINTENANCE_LIMIT_MS = 300_000;
export interface ArchiveClient {
	/** The store in use; absent when no connection string was found. */
	readonly url?: string;
	/** Query rows; throws when the store refuses or times out. */
	query<T>(text: string, values?: readonly unknown[], limitMs?: number): Promise<T[]>;
	/** Close the pool; safe to call twice. */
	end(): Promise<void>;
}

type SqlClient = {
	unsafe<T = unknown>(text: string, values?: readonly unknown[], limitMs?: number): Promise<T[]>;
	/** `timeout` is in seconds; without it Bun waits for every pending query, forever if the server never answers. */
	end?: (options?: { timeout: number }) => Promise<void>;
};

export interface ArchiveClientOptions {
	env?: NodeJS.ProcessEnv;
	/** Reads a connection string from disk when the environment has none. */
	readFile?: (path: string) => string | undefined;
	/** Connects; absent means a real `Bun.SQL`. Tests pass a fake. */
	connect?: (url: string) => SqlClient;
}

type BunSqlClient = Pick<SqlClient, "unsafe" | "end"> & {
	begin<T>(run: (tx: Pick<SqlClient, "unsafe">) => Promise<T>): Promise<T>;
};

/**
 * Each statement in its own transaction under `set local statement_timeout`: the pooled host refuses the setting as a
 * startup option and Bun ignores `connection`, and `set local` ends with the transaction on a shared connection.
 */
function limited(sql: BunSqlClient): SqlClient {
	return {
		unsafe: <T>(text: string, values?: readonly unknown[], limitMs = ARCHIVE_STATEMENT_LIMIT_MS) =>
			sql.begin(async tx => {
				await tx.unsafe(`set local statement_timeout = ${limitMs}`);
				return tx.unsafe<T>(text, values);
			}),
		end: async options => sql.end?.(options),
	};
}
function dsnFromFile(path: string): string | undefined {
	try {
		const absolute = path.startsWith("~/") ? `${process.env.HOME ?? ""}/${path.slice(2)}` : path;
		return readFileSync(absolute, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * A client over `SESSIONS_DB_URL`. `query` is `unsafe` because values are bound parameters and the
 * statement text is this module's own — nothing from a transcription or a prompt is ever inlined.
 */
export function openArchiveClient(options: ArchiveClientOptions = {}): ArchiveClient {
	const env = options.env ?? process.env;
	const readFile = options.readFile ?? dsnFromFile;
	const url = (env.SESSIONS_DB_URL ?? "").trim() || readFile(ARCHIVE_DSN_FILE);
	if (!url) {
		return {
			query: async () => [],
			end: async () => {},
		};
	}
	let client: SqlClient | undefined;
	const connect = (): SqlClient => {
		if (client) return client;
		if (options.connect) {
			client = options.connect(url);
			return client;
		}
		// `Bun.SQL` is present in every omp runtime (it is how sessions reach Postgres today).
		const BunSql = (globalThis as { Bun?: { SQL?: new (url: string, options?: object) => BunSqlClient } }).Bun?.SQL;
		if (!BunSql) throw new Error("Bun.SQL is unavailable in this runtime");
		client = limited(new BunSql(url, ARCHIVE_POOL_OPTIONS));
		return client;
	};
	let closed = false;
	return {
		url,
		async query<T>(text: string, values?: readonly unknown[], limitMs?: number): Promise<T[]> {
			if (closed) return [];
			return connect().unsafe<T>(text, values, limitMs);
		},
		async end() {
			if (closed) return;
			closed = true;
			await client?.end?.({ timeout: 1 }).catch(() => {});
			client = undefined;
		},
	};
}
