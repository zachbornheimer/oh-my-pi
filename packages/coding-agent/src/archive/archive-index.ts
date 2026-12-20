import schema from "./archive-index.sql" with { type: "text" };
import type { ArchiveDatabase } from "./neon-archive";

/** Explicit migration, not a side effect of an archive read. Triggers own every later append/rewrite/delete. */
export async function installArchiveIndex(database: ArchiveDatabase): Promise<void> {
	await database.unsafe(
		`BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'; LOCK TABLE public.omp_session_files IN SHARE ROW EXCLUSIVE MODE; LOCK TABLE public.omp_session_files_entries IN SHARE ROW EXCLUSIVE MODE; ${schema} COMMIT;`,
	);
}

/** One primary-key-scoped backfill. Serialize against the writer's catalog row before recording coverage. */
export async function backfillArchivePath(database: ArchiveDatabase, file: string): Promise<void> {
	await database.unsafe(
		`WITH locked AS MATERIALIZED (
 SELECT path,byte_len,mtime_ms,content FROM public.omp_session_files WHERE path=$1 FOR UPDATE
 ), projected AS MATERIALIZED (
 SELECT public.omp_archive_project(entries.path,entries.seq,entries.line) FROM locked
 JOIN public.omp_session_files_entries entries ON entries.path=locked.path
 ), legacy_projection AS MATERIALIZED (
 SELECT public.omp_archive_project(path,0,content) FROM locked
 ) INSERT INTO public.omp_archive_coverage(path,byte_len,mtime_ms)
 SELECT path,byte_len,mtime_ms FROM locked
 WHERE (SELECT count(*) FROM projected)>=0 AND (SELECT count(*) FROM legacy_projection)>=0
 ON CONFLICT(path) DO UPDATE SET byte_len=excluded.byte_len,mtime_ms=excluded.mtime_ms`,
		[file],
	);
}

/** Unattempted historical records precede retries; a canceled path cannot pin the batch head. */
export async function backfillArchiveBatch(database: ArchiveDatabase, since: number, limit = 8): Promise<number> {
	const paths = await database.unsafe(
		`SELECT files.path FROM public.omp_session_files files
 LEFT JOIN public.omp_archive_coverage covered ON covered.path=files.path
 LEFT JOIN public.omp_archive_attempts attempt ON attempt.path=files.path
 WHERE files.mtime_ms >= $1 AND files.path ~ '_[0-9a-fA-F-]{36}\\.jsonl$'
 AND (covered.path IS NULL OR covered.byte_len<>files.byte_len OR covered.mtime_ms<>files.mtime_ms)
 ORDER BY (covered.path IS NOT NULL),attempt.attempted_at NULLS FIRST,files.mtime_ms,files.path LIMIT $2`,
		[since, limit],
	);
	let completed = 0;
	for (const row of paths) {
		if (!row || typeof row !== "object" || !("path" in row) || typeof row.path !== "string")
			throw new Error("Archive backfill catalog returned an invalid path");
		await database.unsafe(
			`INSERT INTO public.omp_archive_attempts(path,attempted_at) VALUES($1,clock_timestamp()) ON CONFLICT(path) DO UPDATE SET attempted_at=excluded.attempted_at`,
			[row.path],
		);
		try {
			await backfillArchivePath(database, row.path);
			completed++;
		} catch (error) {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "57014") throw error;
		}
	}
	return completed;
}

if (import.meta.main) {
	const dsn = process.env.SESSIONS_DB_URL?.trim();
	if (!dsn) throw new Error("Archive index maintenance needs SESSIONS_DB_URL");
	const database = new Bun.SQL(dsn, { max: 1, connectionTimeout: 10 });
	try {
		// `install` owns its transaction. Every other statement gets a bound that ends with its own, so a timeout never leaks onto the pooled connection.
		const bounded: ArchiveDatabase = {
			unsafe: (query, values) =>
				database.begin(async tx => {
					await tx.unsafe("SET LOCAL statement_timeout = '15s'");
					return tx.unsafe(query, values);
				}),
		};
		const [operation, ...paths] = process.argv.slice(2);
		if (operation === "install") await installArchiveIndex(database);
		else if (operation === "backfill" && paths.length)
			for (const file of paths) await backfillArchivePath(bounded, file);
		else if (operation === "tick" && paths.length === 1)
			console.log({ backfilled: await backfillArchiveBatch(bounded, Date.parse(paths[0])) });
		else throw new Error("Usage: archive-index.ts install | backfill <exact-storage-path> [...] | tick <since-date>");
	} finally {
		await database.close();
	}
}
