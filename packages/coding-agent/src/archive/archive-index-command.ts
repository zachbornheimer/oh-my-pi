import { withArchiveDatabase, type ArchiveDatabase } from "./archive-database";
import { backfillArchivePath, installArchiveIndex } from "./archive-index";

const BACKFILL_BATCH_LIMIT = 8;

/** Unattempted historical records precede retries; one canceled path cannot pin the batch head. */
export async function backfillArchiveBatch(database: ArchiveDatabase, since: number, limit = BACKFILL_BATCH_LIMIT): Promise<number> {
	if (!Number.isFinite(since)) throw new Error("Archive backfill since must be an ISO date");
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > BACKFILL_BATCH_LIMIT) throw new Error("Archive backfill limit must be an integer from 1 through 8");
	const paths = await database.unsafe(
		`SELECT files.path FROM public.omp_session_files files
 LEFT JOIN public.omp_archive_coverage covered ON covered.path=files.path
 LEFT JOIN public.omp_archive_attempts attempt ON attempt.path=files.path
 WHERE files.mtime_ms >= $1 AND files.path ~ '_[0-9a-fA-F-]{36}\\.jsonl$'
 AND (covered.path IS NULL OR covered.byte_len<>files.byte_len OR covered.mtime_ms<>files.mtime_ms
 OR covered.projection_version<>public.omp_archive_projection_version())
 ORDER BY (covered.path IS NOT NULL),attempt.attempted_at NULLS FIRST,files.mtime_ms,files.path LIMIT $2`, [since, limit],
	);
	let completed = 0;
	for (const row of paths) {
		if (!row || typeof row !== "object" || !("path" in row) || typeof row.path !== "string")
			throw new Error("Archive backfill catalog returned an invalid path");
		await database.unsafe(
			"INSERT INTO public.omp_archive_attempts(path,attempted_at) VALUES($1,clock_timestamp()) ON CONFLICT(path) DO UPDATE SET attempted_at=excluded.attempted_at",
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

export async function runArchiveIndexCommand(database: ArchiveDatabase, args: readonly string[]): Promise<void> {
	const [operation, ...paths] = args;
	if (operation === "install" && paths.length === 0) await installArchiveIndex(database);
	else if (operation === "backfill" && paths.length) {
		for (const storagePath of paths) await backfillArchivePath(database, storagePath);
	} else if (operation === "tick" && paths.length === 1) {
		console.log({ backfilled: await backfillArchiveBatch(database, Date.parse(paths[0])) });
	} else throw new Error("Usage: archive-index-command.ts install | backfill <exact-storage-path> [...] | tick <since-date>");
}

if (import.meta.main) {
	const dsn = process.env.SESSIONS_DB_URL?.trim();
	if (!dsn) throw new Error("Archive index maintenance needs SESSIONS_DB_URL");
	await withArchiveDatabase(dsn, database => runArchiveIndexCommand(database, process.argv.slice(2)));
}
