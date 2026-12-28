import { logger, toError } from "@oh-my-pi/pi-utils";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "./indexed-session-storage";
import { SessionPathAliasBackend, type SessionPathPrefixAlias } from "./session-path-alias";
import { SessionWriteConflictError } from "./session-storage";
import { enoent } from "./session-storage-errors";
import type { SessionTitleUpdate } from "./session-title-slot";

/**
 * Supported `bun:sql` adapter dialects. `Bun.SQL` reports this string on
 * `client.options.adapter`; we detect it once at construction and pick the
 * correct DDL / upsert / concat / byte-slice syntax for the underlying engine.
 */
export type SqlSessionStorageAdapter = "postgres" | "mysql" | "sqlite";

/**
 * SQL executor shared by the pooled client and its transaction-scoped handle.
 * Bun's SQL client exposes a tagged-template API too,
 * but this implementation intentionally uses `unsafe(query, values)` because
 * the table identifier is validated and then inlined while values remain bound
 * parameters.
 */
export interface SqlSessionStorageTransaction {
	unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult>;
}

/** Bun.SQL-compatible client whose transactions make session renames atomic. */
export interface SqlSessionStorageClient extends SqlSessionStorageTransaction {
	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void>;
	/**
	 * `Bun.SQL` exposes the parsed connection options here. We only consult
	 * `adapter` to pick the dialect; the field is typed as
	 * `string | undefined` so the real `Bun.SQL` instance type slots in
	 * without casting (it reports `string | undefined` across adapters).
	 */
	options: { adapter?: string; [key: string]: unknown };
	end?(): Promise<void>;
}

/** Array result returned by `Bun.SQL`, including MySQL mutation metadata. */
export interface SqlSessionStorageResult extends Array<unknown> {
	affectedRows?: number;
}

export interface SqlSessionStorageOptions {
	/** Connected `Bun.SQL` instance (PostgreSQL, MySQL, or SQLite). */
	client: SqlSessionStorageClient;
	/**
	 * Override the auto-detected adapter. Useful when the client is wrapped
	 * (e.g. by a pool) and `client.options.adapter` is unreliable.
	 */
	adapter?: SqlSessionStorageAdapter;
	/**
	 * Table name to use. Default: `omp_session_files` (with the lines reads come from
	 * in `${table}_entries` and the insert-only record in `${table}_log`). Must match
	 * `[A-Za-z_][A-Za-z0-9_]{0,62}` — inlined into prepared statements at
	 * startup, so we accept identifier-safe inputs only (no quoted/dotted
	 * names).
	 */
	table?: string;
	/**
	 * Per-machine home-prefix alias (parsed from `OMP_SESSION_PATH_PREFIX_ALIAS`
	 * by `resolveSessionStorage`): caller paths under `localPrefix` are stored
	 * under `storagePrefix`, so a machine mirroring the same layout under a
	 * different absolute root shares row keys. Unset keeps every key verbatim.
	 */
	pathAlias?: SessionPathPrefixAlias;
	/**
	 * If true, run `CREATE TABLE IF NOT EXISTS` during `create()`.
	 * Default: true. Disable when the table is owned by an external
	 * migration, which then has to create `${table}_entries` and `${table}_log` too.
	 */
	createTable?: boolean;
}

interface DialectQueries {
	createTable: string;
	createEntriesTable: string;
	/** Add metadata and entry-index columns to existing tables created before they existed. */
	addSchemaColumns: readonly string[];
	/** Selects the metadata columns without reading rows; fails when any are missing. */
	probeSchemaColumns: string;
	/** Insert or replace the header metadata row for `path`. Used for `writeText`/`flags="w"` truncate. */
	upsertReplace: string;
	/** Insert a header metadata row only when `path` does not exist. */
	insertIfMissing: string;
	/** Replace a header metadata row only when its current UTF-8 byte length matches. */
	replaceIfSize: string;
	/** Migrate any legacy `content <> ''` header text into `${entriesTable}` before `upsertAppend` on SQLite. */
	migrateLegacyBeforeAppend?: string;
	/** Insert one allocated `(path, seq, line, byte_len)` row into `${entriesTable}` after `upsertAppend` on SQLite/MySQL. */
	insertAppendEntries?: string;
	/** Insert if missing; otherwise append the new line entry and advance `byte_len` and `next_seq`. */
	upsertAppend: string;
	/** Delete all entries for `path` (used on truncate, remove, and move). */
	deleteEntries: string;
	/** Delete entries for `path` with `seq > $2` when a rewrite shrinks a transcript. */
	deleteEntriesAfterSeq: string;
	/** Batch-upsert `count` `(path, seq, line, byte_len)` rows into `${entriesTable}`, skipping unchanged lines. */
	upsertEntriesBatch: (count: number) => string;
	/** Update indexed title metadata without rewriting the JSONL body. */
	updateTitle: string;
	/** Delete a single row by path. */
	/** Lock an existing header row for the rest of the transaction; no row means the path is gone. */
	lockRow: string;
	delete: string;
	/** Move a header row from one path to another. */
	rename: string;
	/** Move all entry rows from one path to another. */
	renameEntries: string;
	/** History table and the triggers that fill it; one transaction, the probed trigger last. */
	createSuperseded: readonly string[];
	/** Runs first in that transaction, so installation gives up instead of queueing writers behind itself. */
	lockSuperseded?: string;
	/** Undoes session state set by {@link lockSuperseded}. */
	unlockSuperseded?: string;
	/** Returns a row once {@link createSuperseded} has been applied. */
	probeSuperseded: string;
	/** The insert-only line record table. */
	createLog: readonly string[];
	/** Fails when the record table is missing. */
	probeLog: string;
	/** Every row of one path without its body, oldest first. */
	readLog: string;
	readLogLine: string;
	/** Binds `count` `(path, line_key, line_hash, line)` rows. */
	insertLog: (count: number) => string;
	/** Adds a `removed` row for each of `count` row ids. */
	markRemoved: (count: number) => string;
	deleteLog: string;
	renameLog: string;
	/** Returns a row when the log holds anything for a path. */
	anyLog: string;
	/** Keep log rows with their session when a build without the log removes or renames it. */
	createLogTriggers: readonly string[];
	probeLogTriggers: string;
	/** Warm the synchronous index without transferring full content. */
	loadIndex: string;
	/** Read the full content for the async `readText` surface. */
	readFull: string;
	/** Read bounded byte windows from the head and tail of the content. */
	readSlices: string;
	/**
	 * Head-window read for a batch of paths: the head slice binds one
	 * placeholder for the prefix length, then `pathParamCount` placeholders for
	 * the paths (one array parameter on adapters with `= ANY(...)`). Callers
	 * chunk batches before building this.
	 */
	readPrefixesHead: (pathParamCount: number) => string;
}

interface IndexRow {
	path: string;
	byte_len: number | bigint | string;
	mtime_ms: number | bigint | string;
	title?: string | null;
	title_source?: string | null;
	title_updated_at?: string | null;
}

interface ContentRow {
	content: string;
}

interface SliceRow {
	head: unknown;
	tail: unknown;
}
/** Paths fetched per batched head read; bounds each query's payload. */
const READ_PREFIX_CHUNK = 256;
/** Entry rows bound per multi-row `INSERT ... ON CONFLICT (path, seq)` batch during full writes. */
const WRITE_ENTRIES_BATCH = 200;
/** A dropped entry line found this close by moved rather than vanished, and is not copied to history. */
const HISTORY_SHIFT_WINDOW = 16;
const HISTORY_INSTALL_ATTEMPTS = 8;

interface LogRow {
	id: number | bigint | string;
	line_key: string;
	line_hash: string;
	removed: number | bigint | string;
}
interface PrefixRow {
	path: string;
	head: unknown;
}

const DEFAULT_TABLE = "omp_session_files";
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const utf8Decoder = new TextDecoder("utf-8");

function joinSql(...parts: readonly string[]): string {
	return parts.join("");
}

/**
 * Split a session body into lines while preserving each `\n` terminator on the
 * line it closes, so `splitSessionLines(content).join("") === content` holds
 * byte-for-byte for every input.
 */
function splitSessionLines(content: string): string[] {
	if (content.length === 0) return [];
	const lines: string[] = [];
	let start = 0;
	while (start < content.length) {
		const newlineIndex = content.indexOf("\n", start);
		if (newlineIndex < 0) {
			lines.push(content.slice(start));
			break;
		}
		lines.push(content.slice(start, newlineIndex + 1));
		start = newlineIndex + 1;
	}
	return lines;
}

/** A session record keeps its identity across rewrites; any other line is its own identity. */
function lineIdentity(line: string): string {
	try {
		const record = JSON.parse(line) as { type?: unknown; id?: unknown };
		if (record.type === "title" || record.type === "session") return record.type;
		if (typeof record.id === "string") return `#${record.id}`;
	} catch {}
	return line;
}

/**
 * A rewrite of a session another writer also wrote: `mine` in its own order, plus every `stored` line this
 * writer never had, after the line it followed there. `had` hashes the lines this writer read or wrote.
 */
function mergeSessionLines(stored: readonly string[], mine: readonly string[], had: ReadonlySet<string>): string[] {
	const slots = new Map(mine.map((line, index) => [lineIdentity(line), index]));
	const merged = [...mine];
	const foreign = new Map<number, string[]>();
	let after = mine.length - 1;
	for (const line of stored) {
		const slot = slots.get(lineIdentity(line));
		if (slot !== undefined) {
			after = slot;
			// This writer left the line as it found it, so the other writer's newer version stands.
			if (had.has(hashLine(mine[slot]!)) && !had.has(hashLine(line))) merged[slot] = line;
		} else if (!had.has(hashLine(line))) addForeignLine(foreign, after, line);
	}
	return spliceLines(merged, foreign);
}

/** A line's content hash. It is stored in the log, so it must not change between runtime versions. */
function hashLine(line: string): string {
	return Bun.hash.xxHash3(line).toString();
}

/** A line's name in the log: its record identity, or its hash when it has none. */
function logKey(line: string, hash: string): string {
	const identity = lineIdentity(line);
	return identity === line ? `=${hash}` : identity;
}

function addForeignLine(foreign: Map<number, string[]>, after: number, line: string): void {
	const lines = foreign.get(after);
	if (lines) lines.push(line);
	else foreign.set(after, [line]);
}

/** `lines` with each group of `foreign` placed after the index it is keyed by; `-1` is the front. */
function spliceLines(lines: readonly string[], foreign: ReadonlyMap<number, readonly string[]>): string[] {
	return [...(foreign.get(-1) ?? []), ...lines.flatMap((line, index) => [line, ...(foreign.get(index) ?? [])])];
}
function detectAdapter(client: SqlSessionStorageClient): SqlSessionStorageAdapter {
	const reported = String(client.options?.adapter ?? "").toLowerCase();
	if (reported === "postgres" || reported === "postgresql" || reported === "pg") return "postgres";
	if (reported === "mysql" || reported === "mariadb") return "mysql";
	if (reported === "sqlite" || reported === "sqlite3") return "sqlite";
	throw new Error(
		`SqlSessionStorage: unable to infer adapter from client.options.adapter=${JSON.stringify(reported)}. ` +
			`Pass an explicit \`adapter\` option ("postgres" | "mysql" | "sqlite").`,
	);
}

/**
 * `${table}_superseded` receives a copy of every line a write is about to destroy, so one writer on a
 * session can never lose another's lines. Database triggers do the copying, which also covers processes
 * running a build that knows nothing about the table. A line is stored once per session, a line that
 * only shifted position is skipped, history follows a renamed session and is purged with a removed one.
 */
function supersededQueries(
	adapter: SqlSessionStorageAdapter,
	table: string,
	entriesTable: string,
): Pick<DialectQueries, "createSuperseded" | "lockSuperseded" | "unlockSuperseded" | "probeSuperseded"> {
	const history = `${table}_superseded`;
	const onRemove = `${table}_hist_rm`;
	const onRename = `${table}_hist_mv`;
	const onContent = `${table}_hist_ct`;
	const onOverwrite = `${table}_hist_upd`;
	const onDrop = `${table}_hist_del`;
	const into = joinSql("INSERT INTO ", history, " (path, seq, line, byte_len)");
	const entry = "SELECT OLD.path, OLD.seq, OLD.line, OLD.byte_len";
	// `remove` deletes the metadata row first, so entries dropped with their session are not copied.
	const lost = joinSql(
		"EXISTS (SELECT 1 FROM ",
		table,
		" WHERE path = OLD.path) AND NOT EXISTS (SELECT 1 FROM ",
		entriesTable,
		" WHERE path = OLD.path AND seq BETWEEN OLD.seq - ",
		String(HISTORY_SHIFT_WINDOW),
		" AND OLD.seq + ",
		String(HISTORY_SHIFT_WINDOW),
		" AND line = OLD.line)",
	);
	const unsavedIn = (column: string): string =>
		joinSql("NOT EXISTS (SELECT 1 FROM ", history, " WHERE path = OLD.path AND line = OLD.", column, ")");
	const unsaved = unsavedIn("line");
	const unsavedContent = unsavedIn("content");
	const purge = joinSql("DELETE FROM ", history, " WHERE path = OLD.path");
	const follow = joinSql("UPDATE ", history, " SET path = NEW.path WHERE path = OLD.path");
	if (adapter === "postgres") {
		const keep = `${table}_hist_keep`;
		// Pinned so the functions resolve the tables whatever `search_path` the writing connection has.
		const fn = "RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS";
		const hashed = (column: string): string =>
			joinSql(
				"NOT EXISTS (SELECT 1 FROM ",
				history,
				" WHERE path = OLD.path AND md5(line) = md5(OLD.",
				column,
				") AND line = OLD.",
				column,
				")",
			);
		return {
			lockSuperseded: `LOCK TABLE ${table}, ${entriesTable} IN SHARE ROW EXCLUSIVE MODE NOWAIT`,
			createSuperseded: [
				joinSql(
					"CREATE TABLE IF NOT EXISTS ",
					history,
					" (path TEXT NOT NULL, seq BIGINT NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, superseded_at TIMESTAMPTZ NOT NULL DEFAULT now())",
				),
				`CREATE INDEX IF NOT EXISTS ${history}_line ON ${history} (path, md5(line))`,
				`CREATE OR REPLACE FUNCTION ${onRemove}() ${fn} $$ BEGIN ${purge}; RETURN NULL; END $$`,
				`CREATE OR REPLACE FUNCTION ${onRename}() ${fn} $$ BEGIN ${follow}; RETURN NULL; END $$`,
				`CREATE OR REPLACE FUNCTION ${onContent}() ${fn} $$ BEGIN ${into} SELECT OLD.path, 0, OLD.content, octet_length(OLD.content) WHERE ${hashed("content")}; RETURN NULL; END $$`,
				`CREATE OR REPLACE FUNCTION ${keep}() ${fn} $$ BEGIN ${into} ${entry} WHERE ${lost} AND ${hashed("line")}; RETURN NULL; END $$`,
				`CREATE OR REPLACE TRIGGER ${onRemove} AFTER DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${onRemove}()`,
				`CREATE OR REPLACE TRIGGER ${onRename} AFTER UPDATE OF path ON ${table} FOR EACH ROW WHEN (OLD.path IS DISTINCT FROM NEW.path) EXECUTE FUNCTION ${onRename}()`,
				`CREATE OR REPLACE TRIGGER ${onContent} AFTER UPDATE OF content ON ${table} FOR EACH ROW WHEN (OLD.content <> '' AND NOT starts_with(NEW.content, OLD.content)) EXECUTE FUNCTION ${onContent}()`,
				`CREATE OR REPLACE TRIGGER ${onOverwrite} AFTER UPDATE OF line ON ${entriesTable} FOR EACH ROW WHEN (OLD.line IS DISTINCT FROM NEW.line) EXECUTE FUNCTION ${keep}()`,
				`CREATE OR REPLACE TRIGGER ${onDrop} AFTER DELETE ON ${entriesTable} FOR EACH ROW EXECUTE FUNCTION ${keep}()`,
			],
			probeSuperseded: joinSql(
				"SELECT 1 AS present FROM pg_trigger WHERE tgrelid = to_regclass('",
				entriesTable,
				"') AND tgname = lower('",
				onDrop,
				"')",
			),
		};
	}
	const trigger = "CREATE TRIGGER IF NOT EXISTS";
	if (adapter === "mysql") {
		return {
			lockSuperseded: "SET SESSION lock_wait_timeout = 1",
			unlockSuperseded: "SET SESSION lock_wait_timeout = DEFAULT",
			createSuperseded: [
				joinSql(
					"CREATE TABLE IF NOT EXISTS ",
					history,
					" (path VARCHAR(512) NOT NULL, seq BIGINT NOT NULL, line LONGTEXT NOT NULL, byte_len INT NOT NULL, superseded_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), KEY (path, line(200))) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
				),
				`${trigger} ${onRemove} AFTER DELETE ON ${table} FOR EACH ROW ${purge}`,
				`${trigger} ${onRename} AFTER UPDATE ON ${table} FOR EACH ROW ${follow} AND NOT (OLD.path <=> NEW.path)`,
				`${trigger} ${onContent} AFTER UPDATE ON ${table} FOR EACH ROW ${into} SELECT OLD.path, 0, OLD.content, length(OLD.content) FROM DUAL WHERE OLD.content <> '' AND NOT (left(NEW.content, char_length(OLD.content)) <=> OLD.content) AND ${unsavedContent}`,
				`${trigger} ${onOverwrite} AFTER UPDATE ON ${entriesTable} FOR EACH ROW ${into} ${entry} FROM DUAL WHERE NOT (OLD.line <=> NEW.line) AND ${lost} AND ${unsaved}`,
				`${trigger} ${onDrop} AFTER DELETE ON ${entriesTable} FOR EACH ROW ${into} ${entry} FROM DUAL WHERE ${lost} AND ${unsaved}`,
			],
			probeSuperseded: joinSql(
				"SELECT 1 AS present FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = '",
				onDrop,
				"'",
			),
		};
	}
	return {
		createSuperseded: [
			joinSql(
				"CREATE TABLE IF NOT EXISTS ",
				history,
				" (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, superseded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
			),
			`CREATE INDEX IF NOT EXISTS ${history}_line ON ${history} (path, line)`,
			`${trigger} ${onRemove} AFTER DELETE ON ${table} BEGIN ${purge}; END`,
			`${trigger} ${onRename} AFTER UPDATE OF path ON ${table} WHEN OLD.path IS NOT NEW.path BEGIN ${follow}; END`,
			`${trigger} ${onContent} AFTER UPDATE OF content ON ${table} WHEN OLD.content <> '' AND substr(NEW.content, 1, length(OLD.content)) IS NOT OLD.content BEGIN ${into} SELECT OLD.path, 0, OLD.content, length(cast(OLD.content AS blob)) WHERE ${unsavedContent}; END`,
			`${trigger} ${onOverwrite} AFTER UPDATE OF line ON ${entriesTable} WHEN OLD.line IS NOT NEW.line BEGIN ${into} ${entry} WHERE ${lost} AND ${unsaved}; END`,
			`${trigger} ${onDrop} AFTER DELETE ON ${entriesTable} BEGIN ${into} ${entry} WHERE ${lost} AND ${unsaved}; END`,
		],
		probeSuperseded: joinSql(
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = '",
			onDrop,
			"'",
		),
	};
}
/** A build that knows nothing about `${table}_log` still removes and renames sessions; the log follows. */
function logTriggers(
	adapter: SqlSessionStorageAdapter,
	table: string,
): Pick<DialectQueries, "createLogTriggers" | "probeLogTriggers"> {
	const log = `${table}_log`;
	const onRemove = `${table}_log_rm`;
	const onRename = `${table}_log_mv`;
	const purge = joinSql("DELETE FROM ", log, " WHERE path = OLD.path");
	const follow = joinSql("UPDATE ", log, " SET path = NEW.path WHERE path = OLD.path");
	if (adapter === "postgres") {
		const fn = "RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS";
		return {
			createLogTriggers: [
				`CREATE OR REPLACE FUNCTION ${onRemove}() ${fn} $$ BEGIN ${purge}; RETURN NULL; END $$`,
				`CREATE OR REPLACE FUNCTION ${onRename}() ${fn} $$ BEGIN ${follow}; RETURN NULL; END $$`,
				`CREATE OR REPLACE TRIGGER ${onRemove} AFTER DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${onRemove}()`,
				`CREATE OR REPLACE TRIGGER ${onRename} AFTER UPDATE OF path ON ${table} FOR EACH ROW WHEN (OLD.path IS DISTINCT FROM NEW.path) EXECUTE FUNCTION ${onRename}()`,
			],
			probeLogTriggers: joinSql(
				"SELECT 1 AS present FROM pg_trigger WHERE tgrelid = to_regclass('",
				table,
				"') AND tgname = lower('",
				onRename,
				"')",
			),
		};
	}
	const trigger = "CREATE TRIGGER IF NOT EXISTS";
	if (adapter === "mysql") {
		return {
			createLogTriggers: [
				`${trigger} ${onRemove} AFTER DELETE ON ${table} FOR EACH ROW ${purge}`,
				`${trigger} ${onRename} AFTER UPDATE ON ${table} FOR EACH ROW ${follow} AND NOT (OLD.path <=> NEW.path)`,
			],
			probeLogTriggers: joinSql(
				"SELECT 1 AS present FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND trigger_name = '",
				onRename,
				"'",
			),
		};
	}
	return {
		createLogTriggers: [
			`${trigger} ${onRemove} AFTER DELETE ON ${table} BEGIN ${purge}; END`,
			`${trigger} ${onRename} AFTER UPDATE OF path ON ${table} WHEN OLD.path IS NOT NEW.path BEGIN ${follow}; END`,
		],
		probeLogTriggers: joinSql(
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = '",
			onRename,
			"'",
		),
	};
}
/**
 * `${table}_log` records every line written to a session. Rows are only added: a changed line is a new row,
 * a dropped one gets a `removed` row. `${table}_entries` is the copy reads come from, and a rewrite puts
 * back any logged line missing from it. Only an explicit remove or rename touches existing log rows.
 */
function logQueries(
	adapter: SqlSessionStorageAdapter,
	table: string,
): Pick<
	DialectQueries,
	| "createLog"
	| "probeLog"
	| "readLog"
	| "readLogLine"
	| "insertLog"
	| "markRemoved"
	| "deleteLog"
	| "renameLog"
	| "anyLog"
	| "createLogTriggers"
	| "probeLogTriggers"
> {
	const log = `${table}_log`;
	const bind = adapter === "postgres" ? (n: number): string => `$${n}` : (_n: number): string => "?";
	const createLog =
		adapter === "mysql"
			? [
					joinSql(
						"CREATE TABLE IF NOT EXISTS ",
						log,
						" (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, path VARCHAR(512) NOT NULL, line_key VARCHAR(512) NOT NULL, line_hash VARCHAR(20) NOT NULL, line LONGTEXT NOT NULL, removed SMALLINT NOT NULL DEFAULT 0, logged_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), KEY (path, id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
					),
				]
			: [
					joinSql(
						"CREATE TABLE IF NOT EXISTS ",
						log,
						" (id ",
						adapter === "postgres" ? "BIGSERIAL" : "INTEGER PRIMARY KEY AUTOINCREMENT",
						", path TEXT NOT NULL, line_key TEXT NOT NULL, line_hash TEXT NOT NULL, line TEXT NOT NULL, removed SMALLINT NOT NULL DEFAULT 0, logged_at ",
						adapter === "postgres"
							? "TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (path, id))"
							: "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
					),
					...(adapter === "sqlite" ? [`CREATE INDEX IF NOT EXISTS ${log}_path ON ${log} (path, id)`] : []),
				];
	return {
		createLog,
		probeLog: joinSql("SELECT id, path, line_key, line_hash, line, removed FROM ", log, " WHERE 1 = 0"),
		readLog: joinSql("SELECT id, line_key, line_hash, removed FROM ", log, " WHERE path = ", bind(1), " ORDER BY id"),
		readLogLine: joinSql("SELECT line FROM ", log, " WHERE path = ", bind(1), " AND id = ", bind(2)),
		insertLog: count =>
			joinSql(
				"INSERT INTO ",
				log,
				" (path, line_key, line_hash, line) VALUES ",
				Array.from(
					{ length: count },
					(_, row) => `(${bind(row * 4 + 1)}, ${bind(row * 4 + 2)}, ${bind(row * 4 + 3)}, ${bind(row * 4 + 4)})`,
				).join(", "),
			),
		markRemoved: count =>
			joinSql(
				"INSERT INTO ",
				log,
				" (path, line_key, line_hash, line, removed) SELECT path, line_key, line_hash, line, 1 FROM ",
				log,
				" WHERE path = ",
				bind(1),
				" AND id IN (",
				Array.from({ length: count }, (_, index) => bind(index + 2)).join(", "),
				") ORDER BY id",
			),
		deleteLog: joinSql("DELETE FROM ", log, " WHERE path = ", bind(1)),
		renameLog: joinSql("UPDATE ", log, " SET path = ", bind(1), " WHERE path = ", bind(2)),
		anyLog: joinSql("SELECT 1 AS present FROM ", log, " WHERE path = ", bind(1), " LIMIT 1"),
		...logTriggers(adapter, table),
	};
}
function buildQueries(adapter: SqlSessionStorageAdapter, table: string, entriesTable: string): DialectQueries {
	const placeholder = adapter === "postgres" ? (n: number): string => `$${n}` : (_n: number): string => "?";
	const superseded = supersededQueries(adapter, table, entriesTable);
	const log = logQueries(adapter, table);

	if (adapter === "mysql") {
		const mysqlWindows = (pathCount: number): string =>
			joinSql(
				"WITH RECURSIVE params(prefix_bytes, suffix_bytes) AS (SELECT ? AS prefix_bytes, ? AS suffix_bytes), target AS (SELECT f.path, f.content, f.next_seq, p.prefix_bytes, p.suffix_bytes FROM ",
				table,
				" f CROSS JOIN params p WHERE f.path IN (",
				Array.from({ length: pathCount }, () => "?").join(", "),
				")), head_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, CAST(f.prefix_bytes AS SIGNED) - e.byte_len FROM target f JOIN ",
				entriesTable,
				" e ON e.path = f.path AND e.seq = 1 WHERE f.prefix_bytes > 0 UNION ALL SELECT e.path, e.seq, e.line, h.rem - e.byte_len FROM head_rows h JOIN ",
				entriesTable,
				" e ON e.path = h.path AND e.seq = h.seq + 1 WHERE h.rem > 0), tail_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, CAST(f.suffix_bytes AS SIGNED) - length(f.content) - e.byte_len FROM target f JOIN ",
				entriesTable,
				" e ON e.path = f.path AND e.seq = f.next_seq - 1 WHERE f.suffix_bytes > length(f.content) UNION ALL SELECT e.path, e.seq, e.line, t.rem - e.byte_len FROM tail_rows t JOIN ",
				entriesTable,
				" e ON e.path = t.path AND e.seq = t.seq - 1 WHERE t.rem > 0 AND t.seq > 1) SELECT h.path, h.seq, substring(cast(h.line AS binary), 1, p.prefix_bytes) AS head, cast('' AS binary) AS tail FROM head_rows h CROSS JOIN params p UNION ALL SELECT t.path, t.seq, cast('' AS binary), right(cast(t.line AS binary), p.suffix_bytes) FROM tail_rows t CROSS JOIN params p UNION ALL SELECT f.path, 9223372036854775807 AS seq, substring(cast(f.content AS binary), 1, f.prefix_bytes), right(cast(f.content AS binary), f.suffix_bytes) FROM target f ORDER BY path, seq",
			);
		return {
			createTable: joinSql(
				"CREATE TABLE IF NOT EXISTS ",
				table,
				" (path VARCHAR(512) NOT NULL PRIMARY KEY, content LONGTEXT NOT NULL, mtime_ms BIGINT NOT NULL, byte_len BIGINT NOT NULL DEFAULT 0, next_seq BIGINT NOT NULL DEFAULT 1, title TEXT NULL, title_source VARCHAR(16) NULL, title_updated_at VARCHAR(64) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
			),
			createEntriesTable: joinSql(
				"CREATE TABLE IF NOT EXISTS ",
				entriesTable,
				" (path VARCHAR(512) NOT NULL, seq BIGINT NOT NULL, line LONGTEXT NOT NULL, byte_len INT NOT NULL, PRIMARY KEY (path, seq)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
			),
			addSchemaColumns: [
				joinSql("ALTER TABLE ", table, " ADD COLUMN byte_len BIGINT NOT NULL DEFAULT 0"),
				joinSql("ALTER TABLE ", table, " ADD COLUMN next_seq BIGINT NOT NULL DEFAULT 1"),
				joinSql("ALTER TABLE ", table, " ADD COLUMN title TEXT NULL"),
				joinSql("ALTER TABLE ", table, " ADD COLUMN title_source VARCHAR(16) NULL"),
				joinSql("ALTER TABLE ", table, " ADD COLUMN title_updated_at VARCHAR(64) NULL"),
			],
			probeSchemaColumns: joinSql(
				"SELECT f.byte_len, f.next_seq, f.title, f.title_source, f.title_updated_at, e.seq, e.line, e.byte_len FROM ",
				table,
				" f LEFT JOIN ",
				entriesTable,
				" e ON e.path = f.path WHERE 1 = 0",
			),
			upsertReplace: joinSql(
				"INSERT INTO ",
				table,
				" (path, content, mtime_ms, byte_len, next_seq, title, title_source, title_updated_at) VALUES (?, '', ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE content = '', mtime_ms = ?, byte_len = ?, next_seq = ?, title = ?, title_source = ?, title_updated_at = ?",
			),
			insertIfMissing: joinSql(
				"INSERT IGNORE INTO ",
				table,
				" (path, content, mtime_ms, byte_len, next_seq, title, title_source, title_updated_at) VALUES (?, '', ?, ?, ?, ?, ?, ?)",
			),
			replaceIfSize: joinSql(
				"UPDATE ",
				table,
				" SET content = '', mtime_ms = ?, byte_len = ?, next_seq = ?, title = ?, title_source = ?, title_updated_at = ? WHERE path = ? AND (CASE WHEN content <> '' THEN byte_len + length(content) ELSE byte_len END) = ?",
			),
			insertAppendEntries: joinSql(
				"INSERT INTO ",
				entriesTable,
				" (path, seq, line, byte_len) SELECT path, next_seq, content, length(content) FROM ",
				table,
				" WHERE path = ? AND content <> '' UNION ALL SELECT ?, COALESCE((SELECT CASE WHEN content <> '' THEN next_seq + 1 ELSE next_seq END FROM ",
				table,
				" WHERE path = ?), 1), ?, ?",
			),
			upsertAppend: joinSql(
				"INSERT INTO ",
				table,
				" (path, content, mtime_ms, byte_len, next_seq) VALUES (?, '', ?, ?, 2) ON DUPLICATE KEY UPDATE byte_len = CASE WHEN content <> '' THEN byte_len + length(content) + ? ELSE byte_len + ? END, next_seq = CASE WHEN content <> '' THEN next_seq + 2 ELSE next_seq + 1 END, content = '', mtime_ms = ?",
			),
			deleteEntries: joinSql("DELETE FROM ", entriesTable, " WHERE path = ?"),
			deleteEntriesAfterSeq: joinSql("DELETE FROM ", entriesTable, " WHERE path = ? AND seq > ?"),
			upsertEntriesBatch: count =>
				joinSql(
					"INSERT INTO ",
					entriesTable,
					" (path, seq, line, byte_len) VALUES ",
					Array.from({ length: count }, () => "(?, ?, ?, ?)").join(", "),
					" ON DUPLICATE KEY UPDATE line = VALUES(line), byte_len = VALUES(byte_len)",
				),
			updateTitle: joinSql(
				"UPDATE ",
				table,
				" SET title = ?, title_source = ?, title_updated_at = ?, mtime_ms = ? WHERE path = ?",
			),
			lockRow: joinSql("SELECT path FROM ", table, " WHERE path = ? FOR UPDATE"),
			delete: joinSql("DELETE FROM ", table, " WHERE path = ?"),
			rename: joinSql("UPDATE ", table, " SET path = ?, mtime_ms = ? WHERE path = ?"),
			renameEntries: joinSql("UPDATE ", entriesTable, " SET path = ? WHERE path = ?"),
			...superseded,
			...log,
			loadIndex: joinSql(
				"SELECT path, mtime_ms, byte_len + length(content) AS byte_len, title, title_source, title_updated_at FROM ",
				table,
			),
			readFull: joinSql(
				"WITH target AS (SELECT path, content FROM ",
				table,
				" WHERE path = ?) SELECT e.line AS content, e.seq FROM target f JOIN ",
				entriesTable,
				" e ON e.path = f.path UNION ALL SELECT content, 9223372036854775807 AS seq FROM target ORDER BY seq",
			),
			readSlices: mysqlWindows(1),
			readPrefixesHead: mysqlWindows,
		};
	}

	const mtimeType = adapter === "postgres" ? "BIGINT" : "INTEGER";
	const byteLengthExpr = adapter === "postgres" ? "octet_length(content)" : "length(cast(content AS blob))";
	const totalBytesExpr = joinSql("byte_len + ", byteLengthExpr);

	const readSlices =
		adapter === "postgres"
			? joinSql(
					"WITH RECURSIVE target AS (SELECT path, content, byte_len, next_seq FROM ",
					table,
					" WHERE path = $3), head_rows(seq, line, rem) AS (SELECT e.seq, e.line, $1::int - e.byte_len FROM target f JOIN ",
					entriesTable,
					" e ON e.path = f.path AND e.seq = 1 WHERE f.content = '' AND $1::int > 0 UNION ALL SELECT e.seq, e.line, h.rem - e.byte_len FROM head_rows h JOIN ",
					entriesTable,
					" e ON e.path = $3 AND e.seq = h.seq + 1 WHERE h.rem > 0), tail_rows(seq, line, rem) AS (SELECT e.seq, e.line, $2::int - e.byte_len FROM target f JOIN ",
					entriesTable,
					" e ON e.path = f.path AND e.seq = f.next_seq - 1 WHERE f.content = '' AND $2::int > 0 AND f.next_seq > 1 UNION ALL SELECT e.seq, e.line, t.rem - e.byte_len FROM tail_rows t JOIN ",
					entriesTable,
					" e ON e.path = $3 AND e.seq = t.seq - 1 WHERE t.rem > 0 AND t.seq > 1), assembled AS (SELECT f.content, CASE WHEN f.content <> '' THEN COALESCE((SELECT string_agg(e.line, '' ORDER BY e.seq ASC) FROM ",
					entriesTable,
					" e WHERE e.path = f.path), '') || f.content ELSE '' END AS legacy_full, COALESCE((SELECT string_agg(line, '' ORDER BY seq ASC) FROM head_rows), '') AS head_text, COALESCE((SELECT string_agg(line, '' ORDER BY seq ASC) FROM tail_rows), '') AS tail_text FROM target f) SELECT CASE WHEN $1::int <= 0 THEN ''::bytea WHEN content <> '' THEN substring(convert_to(legacy_full, 'UTF8') from 1 for $1::int) ELSE substring(convert_to(head_text, 'UTF8') from 1 for $1::int) END AS head, CASE WHEN $2::int <= 0 THEN ''::bytea WHEN content <> '' THEN substring(convert_to(legacy_full, 'UTF8') from greatest(1, octet_length(legacy_full) - $2::int + 1)) ELSE substring(convert_to(tail_text, 'UTF8') from greatest(1, octet_length(tail_text) - $2::int + 1)) END AS tail FROM assembled",
				)
			: joinSql(
					"WITH RECURSIVE params(prefix_bytes, suffix_bytes, target_path) AS (VALUES (?, ?, ?)), target AS (SELECT f.path, f.content, f.byte_len, f.next_seq, p.prefix_bytes, p.suffix_bytes FROM ",
					table,
					" f JOIN params p ON f.path = p.target_path), head_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, f.prefix_bytes - e.byte_len FROM target f JOIN ",
					entriesTable,
					" e ON e.path = f.path AND e.seq = 1 WHERE f.content = '' AND f.prefix_bytes > 0 UNION ALL SELECT e.path, e.seq, e.line, h.rem - e.byte_len FROM head_rows h JOIN ",
					entriesTable,
					" e ON e.path = h.path AND e.seq = h.seq + 1 WHERE h.rem > 0), tail_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, f.suffix_bytes - e.byte_len FROM target f JOIN ",
					entriesTable,
					" e ON e.path = f.path AND e.seq = f.next_seq - 1 WHERE f.content = '' AND f.suffix_bytes > 0 AND f.next_seq > 1 UNION ALL SELECT e.path, e.seq, e.line, t.rem - e.byte_len FROM tail_rows t JOIN ",
					entriesTable,
					" e ON e.path = t.path AND e.seq = t.seq - 1 WHERE t.rem > 0 AND t.seq > 1), assembled AS (SELECT f.content, f.prefix_bytes, f.suffix_bytes, CASE WHEN f.content <> '' THEN COALESCE((SELECT group_concat(line, '') FROM (SELECT line FROM ",
					entriesTable,
					" e WHERE e.path = f.path ORDER BY e.seq ASC)), '') || f.content ELSE '' END AS content_full, COALESCE((SELECT group_concat(line, '') FROM (SELECT line FROM head_rows ORDER BY seq ASC)), '') AS head_text, COALESCE((SELECT group_concat(line, '') FROM (SELECT line FROM tail_rows ORDER BY seq ASC)), '') AS tail_text FROM target f) SELECT CASE WHEN prefix_bytes <= 0 THEN x'' WHEN content <> '' THEN substr(cast(content_full AS blob), 1, prefix_bytes) ELSE substr(cast(head_text AS blob), 1, prefix_bytes) END AS head, CASE WHEN suffix_bytes <= 0 THEN x'' WHEN content <> '' THEN substr(cast(content_full AS blob), -suffix_bytes) ELSE substr(cast(tail_text AS blob), -suffix_bytes) END AS tail FROM assembled",
				);

	return {
		createTable: joinSql(
			"CREATE TABLE IF NOT EXISTS ",
			table,
			" (path TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', mtime_ms ",
			mtimeType,
			" NOT NULL, byte_len ",
			mtimeType,
			" NOT NULL DEFAULT 0, next_seq ",
			mtimeType,
			" NOT NULL DEFAULT 1, title TEXT, title_source TEXT, title_updated_at TEXT)",
		),
		createEntriesTable: joinSql(
			"CREATE TABLE IF NOT EXISTS ",
			entriesTable,
			" (path TEXT NOT NULL, seq ",
			mtimeType,
			" NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY (path, seq))",
		),
		addSchemaColumns: [
			joinSql("ALTER TABLE ", table, " ADD COLUMN byte_len ", mtimeType, " NOT NULL DEFAULT 0"),
			joinSql("ALTER TABLE ", table, " ADD COLUMN next_seq ", mtimeType, " NOT NULL DEFAULT 1"),
			joinSql("ALTER TABLE ", table, " ADD COLUMN title TEXT"),
			joinSql("ALTER TABLE ", table, " ADD COLUMN title_source TEXT"),
			joinSql("ALTER TABLE ", table, " ADD COLUMN title_updated_at TEXT"),
		],
		probeSchemaColumns: joinSql(
			"SELECT f.byte_len, f.next_seq, f.title, f.title_source, f.title_updated_at, e.seq, e.line, e.byte_len FROM ",
			table,
			" f LEFT JOIN ",
			entriesTable,
			" e ON e.path = f.path WHERE 1 = 0",
		),
		upsertReplace: joinSql(
			"INSERT INTO ",
			table,
			" (path, content, mtime_ms, byte_len, next_seq, title, title_source, title_updated_at) VALUES (",
			placeholder(1),
			", '', ",
			placeholder(2),
			", ",
			placeholder(3),
			", ",
			placeholder(4),
			", ",
			placeholder(5),
			", ",
			placeholder(6),
			", ",
			placeholder(7),
			") ON CONFLICT (path) DO UPDATE SET content = '', mtime_ms = excluded.mtime_ms, byte_len = excluded.byte_len, next_seq = excluded.next_seq, title = excluded.title, title_source = excluded.title_source, title_updated_at = excluded.title_updated_at",
		),
		insertIfMissing: joinSql(
			"INSERT INTO ",
			table,
			" (path, content, mtime_ms, byte_len, next_seq, title, title_source, title_updated_at) VALUES (",
			placeholder(1),
			", '', ",
			placeholder(2),
			", ",
			placeholder(3),
			", ",
			placeholder(4),
			", ",
			placeholder(5),
			", ",
			placeholder(6),
			", ",
			placeholder(7),
			") ON CONFLICT (path) DO NOTHING RETURNING path",
		),
		replaceIfSize: joinSql(
			"UPDATE ",
			table,
			" SET content = '', mtime_ms = ",
			placeholder(1),
			", byte_len = ",
			placeholder(2),
			", next_seq = ",
			placeholder(3),
			", title = ",
			placeholder(4),
			", title_source = ",
			placeholder(5),
			", title_updated_at = ",
			placeholder(6),
			" WHERE path = ",
			placeholder(7),
			" AND (",
			totalBytesExpr,
			") = ",
			placeholder(8),
			" RETURNING path",
		),
		migrateLegacyBeforeAppend:
			adapter === "sqlite"
				? joinSql(
						"INSERT OR IGNORE INTO ",
						entriesTable,
						" (path, seq, line, byte_len) SELECT path, next_seq, content, length(cast(content AS blob)) FROM ",
						table,
						" WHERE path = ? AND content <> ''",
					)
				: undefined,
		insertAppendEntries:
			adapter === "sqlite"
				? joinSql("INSERT INTO ", entriesTable, " (path, seq, line, byte_len) VALUES (?, ?, ?, ?)")
				: undefined,
		upsertAppend:
			adapter === "postgres"
				? joinSql(
						"WITH prev AS (SELECT next_seq AS seq, content, octet_length(content) AS prev_bytes FROM ",
						table,
						" WHERE path = $1 AND content <> ''), meta AS (INSERT INTO ",
						table,
						" (path, content, mtime_ms, byte_len, next_seq) VALUES ($1, '', $3, $4, 2) ON CONFLICT (path) DO UPDATE SET content = '', mtime_ms = excluded.mtime_ms, byte_len = CASE WHEN ",
						table,
						".content <> '' THEN ",
						table,
						".byte_len + octet_length(",
						table,
						".content) + excluded.byte_len ELSE ",
						table,
						".byte_len + excluded.byte_len END, next_seq = CASE WHEN ",
						table,
						".content <> '' THEN ",
						table,
						".next_seq + 2 ELSE ",
						table,
						".next_seq + 1 END RETURNING next_seq - 1 AS seq), logged AS (INSERT INTO ",
						table,
						"_log (path, line_key, line_hash, line) VALUES ($1, $5, $6, $2)) INSERT INTO ",
						entriesTable,
						" (path, seq, line, byte_len) SELECT $1, prev.seq, prev.content, prev.prev_bytes FROM prev UNION ALL SELECT $1, meta.seq, $2, $4 FROM meta",
					)
				: joinSql(
						"INSERT INTO ",
						table,
						" (path, content, mtime_ms, byte_len, next_seq) VALUES (?, '', ?, ?, 2) ON CONFLICT (path) DO UPDATE SET content = '', mtime_ms = excluded.mtime_ms, byte_len = CASE WHEN ",
						table,
						".content <> '' THEN ",
						table,
						".byte_len + length(cast(",
						table,
						".content AS blob)) + excluded.byte_len ELSE ",
						table,
						".byte_len + excluded.byte_len END, next_seq = CASE WHEN ",
						table,
						".content <> '' THEN ",
						table,
						".next_seq + 2 ELSE ",
						table,
						".next_seq + 1 END RETURNING next_seq - 1 AS seq",
					),
		deleteEntries: joinSql("DELETE FROM ", entriesTable, " WHERE path = ", placeholder(1)),
		deleteEntriesAfterSeq: joinSql(
			"DELETE FROM ",
			entriesTable,
			" WHERE path = ",
			placeholder(1),
			" AND seq > ",
			placeholder(2),
		),
		upsertEntriesBatch:
			adapter === "postgres"
				? count => {
						const tuples: string[] = [];
						for (let i = 0; i < count; i++) {
							const base = i * 4;
							tuples.push(
								joinSql(
									"($",
									String(base + 1),
									", $",
									String(base + 2),
									", $",
									String(base + 3),
									", $",
									String(base + 4),
									")",
								),
							);
						}
						return joinSql(
							"INSERT INTO ",
							entriesTable,
							" (path, seq, line, byte_len) VALUES ",
							tuples.join(", "),
							" ON CONFLICT (path, seq) DO UPDATE SET line = excluded.line, byte_len = excluded.byte_len WHERE ",
							entriesTable,
							".line IS DISTINCT FROM excluded.line",
						);
					}
				: count =>
						joinSql(
							"INSERT INTO ",
							entriesTable,
							" (path, seq, line, byte_len) VALUES ",
							Array.from({ length: count }, () => "(?, ?, ?, ?)").join(", "),
							" ON CONFLICT (path, seq) DO UPDATE SET line = excluded.line, byte_len = excluded.byte_len WHERE ",
							entriesTable,
							".line IS NOT excluded.line",
						),
		updateTitle: joinSql(
			"UPDATE ",
			table,
			" SET title = ",
			placeholder(1),
			", title_source = ",
			placeholder(2),
			", title_updated_at = ",
			placeholder(3),
			", mtime_ms = ",
			placeholder(4),
			" WHERE path = ",
			placeholder(5),
		),
		lockRow: joinSql(
			"SELECT path FROM ",
			table,
			" WHERE path = ",
			placeholder(1),
			adapter === "postgres" ? " FOR UPDATE" : "",
		),
		delete: joinSql("DELETE FROM ", table, " WHERE path = ", placeholder(1)),
		rename: joinSql(
			"UPDATE ",
			table,
			" SET path = ",
			placeholder(1),
			", mtime_ms = ",
			placeholder(2),
			" WHERE path = ",
			placeholder(3),
			" RETURNING path",
		),
		renameEntries: joinSql("UPDATE ", entriesTable, " SET path = ", placeholder(1), " WHERE path = ", placeholder(2)),
		...superseded,
		...log,
		loadIndex: joinSql(
			"SELECT path, mtime_ms, ",
			totalBytesExpr,
			" AS byte_len, title, title_source, title_updated_at FROM ",
			table,
		),
		readFull:
			adapter === "postgres"
				? joinSql(
						"SELECT COALESCE((SELECT string_agg(e.line, '' ORDER BY e.seq ASC) FROM ",
						entriesTable,
						" e WHERE e.path = ",
						table,
						".path), '') || ",
						table,
						".content AS content FROM ",
						table,
						" WHERE path = $1",
					)
				: joinSql(
						"SELECT COALESCE((SELECT group_concat(line, '') FROM (SELECT line FROM ",
						entriesTable,
						" e WHERE e.path = ",
						table,
						".path ORDER BY e.seq ASC)), '') || ",
						table,
						".content AS content FROM ",
						table,
						" WHERE path = ?",
					),
		readSlices,
		readPrefixesHead:
			adapter === "postgres"
				? _pathParamCount =>
						joinSql(
							"WITH RECURSIVE target AS (SELECT path, content, byte_len FROM ",
							table,
							" WHERE path = ANY($2)), head_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, $1::int - e.byte_len FROM target f JOIN ",
							entriesTable,
							" e ON e.path = f.path AND e.seq = 1 WHERE f.content = '' AND $1::int > 0 UNION ALL SELECT e.path, e.seq, e.line, h.rem - e.byte_len FROM head_rows h JOIN ",
							entriesTable,
							" e ON e.path = h.path AND e.seq = h.seq + 1 WHERE h.rem > 0), agg AS (SELECT path, string_agg(line, '' ORDER BY seq ASC) AS head_text FROM head_rows GROUP BY path) SELECT f.path, CASE WHEN $1::int <= 0 THEN ''::bytea WHEN f.byte_len = 0 THEN substring(convert_to(substring(f.content from 1 for $1::int), 'UTF8') from 1 for $1::int) WHEN f.content <> '' THEN substring(convert_to(COALESCE((SELECT string_agg(e.line, '' ORDER BY e.seq ASC) FROM ",
							entriesTable,
							" e WHERE e.path = f.path), '') || f.content, 'UTF8') from 1 for $1::int) ELSE substring(convert_to(COALESCE(a.head_text, ''), 'UTF8') from 1 for $1::int) END AS head FROM target f LEFT JOIN agg a ON a.path = f.path",
						)
				: pathParamCount =>
						joinSql(
							"WITH RECURSIVE params(prefix_bytes) AS (VALUES (?)), target AS (SELECT path, content, params.prefix_bytes AS prefix_bytes FROM ",
							table,
							" CROSS JOIN params WHERE path IN (",
							Array.from({ length: pathParamCount }, () => "?").join(", "),
							")), head_rows(path, seq, line, rem) AS (SELECT e.path, e.seq, e.line, f.prefix_bytes - e.byte_len FROM target f JOIN ",
							entriesTable,
							" e ON e.path = f.path AND e.seq = 1 WHERE f.content = '' AND f.prefix_bytes > 0 UNION ALL SELECT e.path, e.seq, e.line, h.rem - e.byte_len FROM head_rows h JOIN ",
							entriesTable,
							" e ON e.path = h.path AND e.seq = h.seq + 1 WHERE h.rem > 0), agg AS (SELECT path, group_concat(line, '') AS head_text FROM (SELECT path, line FROM head_rows ORDER BY path ASC, seq ASC) GROUP BY path) SELECT f.path, CASE WHEN f.prefix_bytes <= 0 THEN x'' WHEN f.content <> '' THEN substr(cast((COALESCE((SELECT group_concat(line, '') FROM (SELECT line FROM ",
							entriesTable,
							" e WHERE e.path = f.path ORDER BY e.seq ASC)), '') || f.content) AS blob), 1, f.prefix_bytes) ELSE substr(cast(COALESCE(a.head_text, '') AS blob), 1, f.prefix_bytes) END AS head FROM target f LEFT JOIN agg a ON a.path = f.path",
						),
	};
}

function rowNumber(value: number | bigint | string): number {
	if (typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	return Number.parseInt(value, 10);
}
function rowTitleSource(value: string | null | undefined): SessionTitleUpdate["source"] | undefined {
	return value === "auto" || value === "user" ? value : undefined;
}
function isDuplicateColumnError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return message.includes("duplicate column") || message.includes("already exists");
}

function decodeSqlBytes(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return utf8Decoder.decode(value);
	if (value instanceof ArrayBuffer) return utf8Decoder.decode(new Uint8Array(value));
	return String(value);
}

/**
 * SQL-backed implementation of {@link SessionStorage} using `bun:sql`. Each
 * session JSONL file maps to a lightweight metadata row in `table` keyed by
 * `path` plus `(path, seq, line, byte_len)` read rows in
 * `${table}_entries`; this process keeps only a metadata index (`size`,
 * `mtimeMs`) in memory for synchronous `existsSync` / `statSync` /
 * `listFilesSync` calls.
 *
 * Works against PostgreSQL, MySQL/MariaDB, and SQLite by selecting the
 * dialect-correct DDL, atomic append CTE, delta entry upserts, and bounded
 * head/tail entry queries at construction.
 */
export class SqlSessionStorage extends IndexedSessionStorage {
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #table: string;
	readonly #entriesTable: string;

	constructor(backend: SessionStorageBackend, adapter: SqlSessionStorageAdapter, table: string, entriesTable: string) {
		super(backend);
		this.#adapter = adapter;
		this.#table = table;
		this.#entriesTable = entriesTable;
	}

	/**
	 * Apply the dialect-correct DDL (unless `createTable: false` is set) and warm
	 * the metadata index with every existing row. Must be awaited before passing
	 * the storage into `SessionManager.create()`.
	 */
	static async create(options: SqlSessionStorageOptions): Promise<SqlSessionStorage> {
		const backend = new SqlSessionStorageBackend(options);
		const storage = new SqlSessionStorage(
			options.pathAlias ? new SessionPathAliasBackend(backend, options.pathAlias) : backend,
			backend.adapter,
			backend.table,
			backend.entriesTable,
		);
		await storage.initialize();
		return storage;
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#adapter;
	}

	get table(): string {
		return this.#table;
	}

	get entriesTable(): string {
		return this.#entriesTable;
	}
}

class SqlSessionStorageBackend implements SessionStorageBackend {
	readonly #client: SqlSessionStorageClient;
	readonly #adapter: SqlSessionStorageAdapter;
	readonly #table: string;
	readonly #entriesTable: string;
	readonly #q: DialectQueries;
	readonly #createTable: boolean;
	/** Per path, hashes of the lines this instance read on first load or wrote itself. */
	readonly #had = new Map<string, Set<string>>();
	/** Paths this instance has already copied into the log. */
	readonly #seeded = new Set<string>();

	constructor(options: SqlSessionStorageOptions) {
		this.#client = options.client;
		this.#adapter = options.adapter ?? detectAdapter(options.client);
		const table = options.table ?? DEFAULT_TABLE;
		if (!IDENT_RE.test(table)) {
			throw new Error(`SqlSessionStorage: table name must match ${IDENT_RE.source} (got ${JSON.stringify(table)})`);
		}
		const entriesTable = `${table}_entries`;
		this.#table = table;
		this.#entriesTable = entriesTable;
		this.#q = buildQueries(this.#adapter, table, entriesTable);
		this.#createTable = options.createTable !== false;
	}

	get adapter(): SqlSessionStorageAdapter {
		return this.#adapter;
	}

	get table(): string {
		return this.#table;
	}

	get entriesTable(): string {
		return this.#entriesTable;
	}

	async init(): Promise<void> {
		if (!this.#createTable) return;
		await this.#initSchema();
		await this.#initLog();
		await this.#initTriggers();
	}

	async #initSchema(): Promise<void> {
		if (await this.#probe(this.#q.probeSchemaColumns)) return;
		await this.#client.unsafe(this.#q.createTable);
		await this.#client.unsafe(this.#q.createEntriesTable);
		// ALTER TABLE takes the table's exclusive lock before it can see the column exists, so on a
		// shared store every startup would queue all readers and writers behind in-flight writes.
		if (await this.#probe(this.#q.probeSchemaColumns)) return;
		for (const query of this.#q.addSchemaColumns) {
			try {
				await this.#client.unsafe(query);
			} catch (err) {
				if (!isDuplicateColumnError(err)) throw err;
			}
		}
	}

	/**
	 * Installs the triggers for overwritten-line history and for log rows following their session. Both are
	 * safety nets, never a startup requirement: a busy store, or a role without DDL rights, starts without
	 * them and a later start installs them.
	 */
	async #initTriggers(): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			const missing: string[] = [];
			for (const [probe, create] of [
				[this.#q.probeSuperseded, this.#q.createSuperseded],
				[this.#q.probeLogTriggers, this.#q.createLogTriggers],
			] as const) {
				if (((await this.#client.unsafe(probe)) as unknown[]).length === 0) missing.push(...create);
			}
			if (!missing.length) return;
			try {
				await this.#client.transaction(async transaction => {
					if (this.#q.lockSuperseded) await transaction.unsafe(this.#q.lockSuperseded);
					try {
						for (const query of missing) await transaction.unsafe(query);
					} finally {
						if (this.#q.unlockSuperseded) await transaction.unsafe(this.#q.unlockSuperseded);
					}
				});
				return;
			} catch (error) {
				if (attempt === HISTORY_INSTALL_ATTEMPTS) {
					logger.warn("SQL session history triggers not installed", { error: toError(error).message });
					return;
				}
				await Bun.sleep(attempt * 50);
			}
		}
	}

	/** The record is new to existing stores, so it is created apart from the tables they already have. */
	async #initLog(): Promise<void> {
		if (await this.#probe(this.#q.probeLog)) return;
		try {
			for (const query of this.#q.createLog) await this.#client.unsafe(query);
		} catch (error) {
			// Another process starting at the same moment can create it first.
			if (!(await this.#probe(this.#q.probeLog))) throw error;
		}
	}

	/** Whether `query` runs; false when a table or column it names is missing. */
	async #probe(query: string): Promise<boolean> {
		try {
			await this.#client.unsafe(query);
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (
				!/no such (?:column|table)|unknown column|column .+ does not exist|relation .+ does not exist|table .+ doesn't exist/i.test(
					message,
				)
			)
				throw error;
			return false;
		}
	}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		const rows = (await this.#client.unsafe(this.#q.loadIndex)) as IndexRow[];
		return rows.map(row => ({
			path: row.path,
			size: rowNumber(row.byte_len),
			mtimeMs: rowNumber(row.mtime_ms),
			title: row.title ?? undefined,
			titleSource: rowTitleSource(row.title_source),
			titleUpdatedAt: row.title_updated_at ?? undefined,
		}));
	}

	async readFull(path: string): Promise<string | null> {
		const rows = (await this.#client.unsafe(this.#q.readFull, [path])) as ContentRow[];
		if (!rows.length) return null;
		const content = rows.map(row => row.content).join("");
		// Only the first load counts: a later read may show lines the writer's own body never held.
		if (!this.#had.has(path)) this.#remember(path, splitSessionLines(content));
		return content;
	}

	#remember(path: string, lines: readonly string[]): void {
		let had = this.#had.get(path);
		if (!had) this.#had.set(path, (had = new Set()));
		for (const line of lines) had.add(hashLine(line));
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const values = [prefixBytes, suffixBytes, path];
		const rows = (await this.#client.unsafe(this.#q.readSlices, values)) as SliceRow[];
		if (!rows.length) throw enoent(path);
		if (this.#adapter === "mysql") {
			const head = Buffer.concat(rows.map(row => Buffer.from(row.head as Uint8Array)));
			const tail = Buffer.concat(rows.map(row => Buffer.from(row.tail as Uint8Array)));
			return [
				utf8Decoder.decode(head.subarray(0, prefixBytes)),
				utf8Decoder.decode(tail.subarray(Math.max(0, tail.length - suffixBytes))),
			];
		}
		return [decodeSqlBytes(rows[0]!.head), decodeSqlBytes(rows[0]!.tail)];
	}
	/**
	 * Head `prefixBytes` of every `path`, in batches of
	 * {@link READ_PREFIX_CHUNK} rows: one round trip per batch instead of one
	 * per file. Absent paths are absent from the map.
	 */
	async readPrefixes(paths: readonly string[], prefixBytes: number): Promise<Map<string, string>> {
		const prefixes = new Map<string, string>();
		for (let start = 0; start < paths.length; start += READ_PREFIX_CHUNK) {
			const chunk = paths.slice(start, start + READ_PREFIX_CHUNK);
			const values =
				this.#adapter === "postgres"
					? [prefixBytes, chunk]
					: this.#adapter === "mysql"
						? [prefixBytes, 0, ...chunk]
						: [prefixBytes, ...chunk];
			const rows = (await this.#client.unsafe(this.#q.readPrefixesHead(chunk.length), values)) as PrefixRow[];
			if (this.#adapter === "mysql") {
				const pieces = new Map<string, Buffer[]>();
				for (const row of rows) {
					let parts = pieces.get(row.path);
					if (!parts) pieces.set(row.path, (parts = []));
					parts.push(Buffer.from(row.head as Uint8Array));
				}
				for (const [path, parts] of pieces)
					prefixes.set(path, utf8Decoder.decode(Buffer.concat(parts).subarray(0, prefixBytes)));
			} else for (const row of rows) prefixes.set(row.path, decodeSqlBytes(row.head));
		}
		return prefixes;
	}

	/**
	 * Logs every line of `lines` the record does not hold in that version, and marks the ones `had` shows this
	 * writer dropped. A live logged line this writer never had belongs to someone else: it is returned with
	 * `lines`. `had` undefined means the write replaces the whole file.
	 */
	async #recordLines(
		transaction: SqlSessionStorageTransaction,
		path: string,
		lines: string[],
		had: ReadonlySet<string> | undefined,
	): Promise<string[]> {
		const rows = (await transaction.unsafe(this.#q.readLog, [path])) as LogRow[];
		// Newest row per key; a Map keeps each key where it first appeared.
		const latest = new Map<string, LogRow>();
		for (const row of rows) latest.set(row.line_key, row);
		// Keys of unchanged lines come from the record, so only new and changed lines are parsed.
		const unchanged = new Map<string, string>();
		for (const row of latest.values()) if (!Number(row.removed)) unchanged.set(row.line_hash, row.line_key);

		const slots = new Map<string, number>();
		const added: string[] = [];
		for (let index = 0; index < lines.length; index++) {
			const line = lines[index]!;
			const hash = hashLine(line);
			let key = unchanged.get(hash);
			if (key === undefined) {
				key = logKey(line, hash);
				added.push(path, key, hash, line);
			}
			slots.set(key, index);
		}

		const dropped: LogRow["id"][] = [];
		const foreign = new Map<number, string[]>();
		let after = lines.length - 1;
		for (const row of latest.values()) {
			if (Number(row.removed)) continue;
			const slot = slots.get(row.line_key);
			if (slot !== undefined) after = slot;
			else if (!had || had.has(row.line_hash)) dropped.push(row.id);
			else {
				const [found] = (await transaction.unsafe(this.#q.readLogLine, [path, row.id])) as { line: string }[];
				addForeignLine(foreign, after, found!.line);
			}
		}

		await this.#insertLog(transaction, added);
		for (let start = 0; start < dropped.length; start += WRITE_ENTRIES_BATCH) {
			const ids = dropped.slice(start, start + WRITE_ENTRIES_BATCH);
			await transaction.unsafe(this.#q.markRemoved(ids.length), [path, ...ids]);
		}
		return foreign.size ? spliceLines(lines, foreign) : lines;
	}
	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const mine = splitSessionLines(content);
		const had = this.#had.get(path) ?? new Set<string>();
		const titleValues = [title?.title ?? null, title?.source ?? null, title?.updatedAt ?? null];
		await this.#client.transaction(async transaction => {
			await this.#seedLog(transaction, path);
			let lines = mine;
			let totalBytes = Buffer.byteLength(content, "utf8");
			const replace = async (): Promise<void> => {
				const row = [mtimeMs, totalBytes, lines.length + 1, ...titleValues];
				await transaction.unsafe(
					this.#q.upsertReplace,
					this.#adapter === "mysql" ? [path, ...row, ...row] : [path, ...row],
				);
			};
			if (expectedSize === undefined) {
				await replace();
			} else {
				const row = [mtimeMs, totalBytes, lines.length + 1, ...titleValues];
				const result =
					expectedSize === null
						? await transaction.unsafe(this.#q.insertIfMissing, [path, ...row])
						: await transaction.unsafe(this.#q.replaceIfSize, [...row, path, expectedSize]);
				const written = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
				if (!written) {
					// Another writer got here first. Create-only stays create-only, and a removed session stays removed.
					const mergeable =
						expectedSize !== null && (await transaction.unsafe(this.#q.lockRow, [path])).length > 0;
					const rows = (await transaction.unsafe(this.#q.readFull, [path])) as ContentRow[];
					const stored = rows.map(entry => entry.content).join("");
					if (!mergeable) {
						const actualSize = rows.length ? Buffer.byteLength(stored, "utf8") : null;
						throw new SessionWriteConflictError(path, expectedSize, actualSize);
					}
					if (this.#adapter !== "mysql" || Buffer.byteLength(stored, "utf8") !== expectedSize) {
						lines = mergeSessionLines(splitSessionLines(stored), mine, had);
						totalBytes = Buffer.byteLength(lines.join(""), "utf8");
						await replace();
					}
				}
			}
			// The metadata row is written, so its lock orders this with every other writer of the session.
			const logged = await this.#recordLines(transaction, path, lines, expectedSize == null ? undefined : had);
			if (logged !== lines) {
				lines = logged;
				totalBytes = Buffer.byteLength(lines.join(""), "utf8");
				await replace();
			}
			if (!lines.length) {
				await transaction.unsafe(this.#q.deleteEntries, [path]);
				return;
			}
			await transaction.unsafe(this.#q.deleteEntriesAfterSeq, [path, lines.length]);
			for (let start = 0; start < lines.length; start += WRITE_ENTRIES_BATCH) {
				const end = Math.min(start + WRITE_ENTRIES_BATCH, lines.length);
				const values: unknown[] = [];
				for (let index = start; index < end; index++) {
					const line = lines[index]!;
					values.push(path, index + 1, line, Buffer.byteLength(line, "utf8"));
				}
				await transaction.unsafe(this.#q.upsertEntriesBatch(end - start), values);
			}
		});
		this.#seeded.add(path);
		// Only this writer's lines: a line merged in from another writer must stay foreign to it.
		if (expectedSize === undefined) this.#had.delete(path);
		this.#remember(path, mine);
	}

	/** Appends `(path, line_key, line_hash, line)` value groups to the log. */
	async #insertLog(transaction: SqlSessionStorageTransaction, values: readonly string[]): Promise<void> {
		for (let start = 0; start < values.length; start += WRITE_ENTRIES_BATCH * 4) {
			const batch = values.slice(start, start + WRITE_ENTRIES_BATCH * 4);
			await transaction.unsafe(this.#q.insertLog(batch.length / 4), batch);
		}
	}

	/**
	 * Copies a session stored before the log existed into it, ahead of the first change this instance makes,
	 * so a line that change drops is already on record.
	 */
	async #seedLog(transaction: SqlSessionStorageTransaction, path: string): Promise<void> {
		if (this.#seeded.has(path)) return;
		if (((await transaction.unsafe(this.#q.lockRow, [path])) as unknown[]).length === 0) return;
		if (((await transaction.unsafe(this.#q.anyLog, [path])) as unknown[]).length > 0) return;
		const rows = (await transaction.unsafe(this.#q.readFull, [path])) as ContentRow[];
		const values: string[] = [];
		for (const line of splitSessionLines(rows.map(row => row.content).join(""))) {
			const hash = hashLine(line);
			values.push(path, logKey(line, hash), hash, line);
		}
		await this.#insertLog(transaction, values);
	}
	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		await this.#client.unsafe(this.#q.updateTitle, [
			title.title ?? null,
			title.source ?? null,
			title.updatedAt,
			mtimeMs,
			path,
		]);
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		const segments = splitSessionLines(line);
		if (!segments.length) return;
		await this.#client.transaction(async transaction => {
			this.#remember(path, segments);
			// Allocate the path and hold its metadata row across legacy normalization and every entry insert.
			const lock =
				this.#adapter === "mysql"
					? joinSql(
							"INSERT INTO ",
							this.#table,
							" (path, content, mtime_ms) VALUES (?, '', ?) ON DUPLICATE KEY UPDATE path = path",
						)
					: joinSql(
							"INSERT INTO ",
							this.#table,
							" (path, content, mtime_ms) VALUES (",
							this.#adapter === "postgres" ? "$1, '', $2" : "?, '', ?",
							") ON CONFLICT (path) DO UPDATE SET path = excluded.path",
						);
			await transaction.unsafe(lock, [path, mtimeMs]);
			await this.#seedLog(transaction, path);
			for (const segment of segments) {
				const byteLen = Buffer.byteLength(segment, "utf8");
				const hash = hashLine(segment);
				const key = logKey(segment, hash);
				// Postgres logs the line inside the append statement, which saves a round trip.
				if (this.#adapter !== "postgres")
					await transaction.unsafe(this.#q.insertLog(1), [path, key, hash, segment]);
				if (this.#adapter === "postgres") {
					await transaction.unsafe(this.#q.upsertAppend, [path, segment, mtimeMs, byteLen, key, hash]);
				} else if (this.#adapter === "mysql") {
					await transaction.unsafe(this.#q.insertAppendEntries!, [path, path, path, segment, byteLen]);
					await transaction.unsafe(this.#q.upsertAppend, [path, mtimeMs, byteLen, byteLen, byteLen, mtimeMs]);
				} else {
					await transaction.unsafe(this.#q.migrateLegacyBeforeAppend!, [path]);
					const rows = (await transaction.unsafe(this.#q.upsertAppend, [path, mtimeMs, byteLen])) as {
						seq: number | bigint | string;
					}[];
					await transaction.unsafe(this.#q.insertAppendEntries!, [
						path,
						rowNumber(rows[0]!.seq),
						segment,
						byteLen,
					]);
				}
			}
		});
		this.#seeded.add(path);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	async remove(paths: string[]): Promise<void> {
		await this.#client.transaction(async transaction => {
			for (const path of paths) this.#had.delete(path);
			for (const path of paths) this.#seeded.delete(path);
			for (const path of paths) {
				// Delete metadata first: its row lock serializes against append/rewrite before entry removal.
				await transaction.unsafe(this.#q.delete, [path]);
				await transaction.unsafe(this.#q.deleteEntries, [path]);
				await transaction.unsafe(this.#q.deleteLog, [path]);
			}
		});
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		if (src === dst) {
			if ((await this.readFull(src)) === null) throw enoent(src);
			return;
		}
		await this.#client.transaction(async transaction => {
			await transaction.unsafe(this.#q.delete, [dst]);
			await transaction.unsafe(this.#q.deleteEntries, [dst]);
			await transaction.unsafe(this.#q.deleteLog, [dst]);
			const result = await transaction.unsafe(this.#q.rename, [dst, mtimeMs, src]);
			const moved = this.#adapter === "mysql" ? result.affectedRows === 1 : result.length === 1;
			if (!moved) throw enoent(src);
			await transaction.unsafe(this.#q.renameEntries, [dst, src]);
			await transaction.unsafe(this.#q.renameLog, [dst, src]);
		});
		const had = this.#had.get(src);
		this.#had.delete(src);
		this.#seeded.delete(src);
		this.#seeded.delete(dst);
		if (had) this.#had.set(dst, had);
		else this.#had.delete(dst);
	}
}
