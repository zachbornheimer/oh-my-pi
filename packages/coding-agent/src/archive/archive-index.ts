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
 DROP TRIGGER IF EXISTS omp_archive_entry_changed ON public.omp_session_files_entries;
 CREATE TRIGGER omp_archive_entry_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files_entries FOR EACH ROW EXECUTE FUNCTION public.omp_archive_entry_changed();
 DROP TRIGGER IF EXISTS omp_archive_file_changed ON public.omp_session_files;
 CREATE TRIGGER omp_archive_file_changed AFTER INSERT OR UPDATE OR DELETE ON public.omp_session_files FOR EACH ROW EXECUTE FUNCTION public.omp_archive_file_changed();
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

