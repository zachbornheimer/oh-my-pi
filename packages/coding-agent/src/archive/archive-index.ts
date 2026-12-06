import schema from "./archive-index.sql" with { type: "text" };
import type { ArchiveDatabase } from "./archive-database";

/** Explicit migration, not a side effect of an archive read. Triggers own every later append/rewrite/delete. */
export async function installArchiveIndex(database: ArchiveDatabase): Promise<void> {
	await database.unsafe(
		`BEGIN;
 SET LOCAL lock_timeout='5s';
 LOCK TABLE public.omp_session_files IN SHARE ROW EXCLUSIVE MODE;
 LOCK TABLE public.omp_session_files_entries IN SHARE ROW EXCLUSIVE MODE;
 ${schema}
 COMMIT;`,
	);
}

/** One primary-key-scoped backfill. Serialize against the writer's catalog row before recording coverage. */
export async function backfillArchivePath(database: ArchiveDatabase, storagePath: string): Promise<void> {
	await database.unsafe(
		"SELECT public.omp_archive_backfill($1)",
		[storagePath],
	);
}

