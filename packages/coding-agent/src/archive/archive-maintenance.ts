import type { ArchiveDatabase } from "./archive-database";
import { backfillArchivePath } from "./archive-index";

const BACKFILL_BATCH_LIMIT = 8;

/** A bounded maintenance pass: unattempted historical paths precede retries and fresh arrivals. */
export async function backfillArchiveBatch(database: ArchiveDatabase, since: number): Promise<number> {
	if (!Number.isFinite(since)) throw new Error("Archive backfill since must be an ISO date");
	const paths = await database.unsafe(
		`SELECT files.path FROM public.omp_session_files files
 LEFT JOIN public.omp_archive_coverage covered ON covered.path=files.path
 LEFT JOIN public.omp_archive_attempts attempt ON attempt.path=files.path
 WHERE files.mtime_ms >= $1 AND files.path ~ '_[0-9a-fA-F-]{36}\\.jsonl$'
 AND (covered.path IS NULL OR covered.byte_len<>files.byte_len OR covered.mtime_ms<>files.mtime_ms
 OR covered.projection_version<>public.omp_archive_projection_version())
 ORDER BY (covered.path IS NOT NULL),attempt.attempted_at NULLS FIRST,files.mtime_ms,files.path LIMIT $2`, [since, BACKFILL_BATCH_LIMIT],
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
