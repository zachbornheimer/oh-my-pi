/**
 * Reads a transcript too large for the database to assemble. PostgreSQL builds `string_agg` as one value, which
 * fails with `out of memory` at a few hundred MiB on a small compute, so the rows are fetched in `seq` ranges and
 * joined here. PostgreSQL splits the ranges across several connections that share one snapshot, so a concurrent
 * rewrite cannot mix two versions of the transcript.
 */
import type { SqlSessionStorageClient, SqlSessionStorageTransaction } from "./sql-session-storage";

/** Transcripts above this many bytes are read in ranges instead of aggregated by the database. */
export const PAGED_READ_BYTES = 64 * 1024 * 1024;
/** Connections a split read uses: one streams about 1.4 MB/s from Neon, eight about 12 MB/s. */
export const PAGED_READ_CONNECTIONS = 8;
/** `seq` values one range query spans. */
const PAGE_SPAN = 256;
const SNAPSHOT_ISOLATION = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";
const SNAPSHOT_ID_RE = /^[0-9A-F]+-[0-9A-F]+-\d+$/i;

/** The two statements a paged read issues, built with the dialect's other queries. */
export interface PagedReadQueries {
	/** One row per file: its legacy `content` and the highest entry `seq` as `last_seq`. Binds the path. */
	file: string;
	/** Entry lines in `seq` order. Binds the path, the first `seq` and the `seq` past the last. */
	page: string;
}

export interface PagedReadSource {
	client: SqlSessionStorageClient;
	/** Opens the wider, short-lived pool one PostgreSQL read is split across; unset reads over `client`. */
	openBulkReader?: () => SqlSessionStorageClient;
	/** PostgreSQL: the ranges are read from one snapshot, which `openBulkReader` connections share. */
	snapshots: boolean;
	queries: PagedReadQueries;
}

/** The whole transcript at `path` (entry rows in `seq` order, then legacy `content`), or `null` when absent. */
export async function readTranscriptPaged(source: PagedReadSource, path: string): Promise<string | null> {
	const { snapshots, queries } = source;
	const bulk = snapshots ? source.openBulkReader?.() : undefined;
	const reader = bulk ?? source.client;
	let body: string | null = null;
	try {
		await reader.transaction(async leader => {
			if (snapshots) await leader.unsafe(SNAPSHOT_ISOLATION);
			const [file] = (await leader.unsafe(queries.file, [path])) as {
				content: string;
				last_seq: number | bigint | string | null;
			}[];
			if (!file) return;
			const pages = Array.from<string>({
				length: file.last_seq === null ? 0 : Math.floor(Number(file.last_seq) / PAGE_SPAN) + 1,
			});
			const fetchPage = async (run: SqlSessionStorageTransaction, page: number): Promise<void> => {
				const values = [path, page * PAGE_SPAN, (page + 1) * PAGE_SPAN];
				const rows = (await run.unsafe(queries.page, values)) as { line: string }[];
				pages[page] = rows.map(row => row.line).join("");
			};
			let next = 0;
			const pull = async (run: SqlSessionStorageTransaction): Promise<void> => {
				for (let page = next++; page < pages.length; page = next++) await fetchPage(run, page);
			};
			// Helpers only add bandwidth: the leader never waits for one that has no connection yet.
			const working: Promise<void>[] = [];
			if (bulk && pages.length > 1) {
				const [exported] = (await leader.unsafe("SELECT pg_export_snapshot() AS id")) as { id: string }[];
				// `SET TRANSACTION SNAPSHOT` takes no bound parameter, so the server's own id is checked first.
				const id = exported?.id ?? "";
				if (!SNAPSHOT_ID_RE.test(id)) throw new Error(`Unexpected PostgreSQL snapshot id ${JSON.stringify(id)}`);
				const help = async (run: SqlSessionStorageTransaction): Promise<void> => {
					await run.unsafe(SNAPSHOT_ISOLATION);
					await run.unsafe(`SET TRANSACTION SNAPSHOT '${id}'`);
					await pull(run);
				};
				for (let helper = 1; helper < PAGED_READ_CONNECTIONS; helper++) {
					bulk
						.transaction(async run => {
							// With every page claimed, the leader may have ended and taken the snapshot with it.
							if (next >= pages.length) return;
							const work = help(run);
							working.push(work);
							await work;
							// A helper's failure costs speed only: the leader reads whatever page it left.
						})
						.catch(() => {});
				}
			}
			try {
				await pull(leader);
			} finally {
				// The snapshot lives as long as this transaction, so started helpers settle before it ends.
				next = pages.length;
				await Promise.allSettled(working);
			}
			for (let page = 0; page < pages.length; page++) {
				if (pages[page] === undefined) await fetchPage(leader, page);
			}
			body = pages.join("") + file.content;
		});
	} finally {
		await bulk?.end?.();
	}
	return body;
}
