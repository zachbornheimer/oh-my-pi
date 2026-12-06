import { withArchiveDatabase, type ArchiveDatabase } from "./archive-database";
import { backfillArchivePath, installArchiveIndex } from "./archive-index";

import { backfillArchiveBatch } from "./archive-maintenance";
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
