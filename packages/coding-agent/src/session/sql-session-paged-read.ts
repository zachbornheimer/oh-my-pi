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

export interface PagedReadSource {
	client: SqlSessionStorageClient;
	/** Opens the wider, short-lived pool one PostgreSQL read is split across; unset reads over `client`. */
	openBulkReader?: () => SqlSessionStorageClient;
	adapter: "postgres" | "sqlite";
	table: string;
	entriesTable: string;
}

/** The whole transcript at `path` (entry rows in `seq` order, then legacy `content`), or `null` when absent. */
export async function readTranscriptPaged(source: PagedReadSource, path: string): Promise<string | null> {
	const { adapter, table, entriesTable } = source;
	const postgres = adapter === "postgres";
	const [first, second, third] = postgres ? ["$1", "$2", "$3"] : ["?", "?", "?"];
	const fileQuery = `SELECT f.content, (SELECT max(e.seq) FROM ${entriesTable} e WHERE e.path = f.path) AS last_seq FROM ${table} f WHERE f.path = ${first}`;
	const pageQuery = `SELECT line FROM ${entriesTable} WHERE path = ${first} AND seq >= ${second} AND seq < ${third} ORDER BY seq`;
	const bulk = postgres ? source.openBulkReader?.() : undefined;
	const reader = bulk ?? source.client;
	let body: string | null = null;
	try {
		await reader.transaction(async leader => {
			if (postgres) await leader.unsafe(SNAPSHOT_ISOLATION);
			const [file] = (await leader.unsafe(fileQuery, [path])) as {
				content: string;
				last_seq: number | bigint | string | null;
			}[];
			if (!file) return;
			const pages = Array.from<string>({
				length: file.last_seq === null ? 0 : Math.floor(Number(file.last_seq) / PAGE_SPAN) + 1,
			});
			let next = 0;
			const pull = async (run: SqlSessionStorageTransaction): Promise<void> => {
				for (let page = next++; page < pages.length; page = next++) {
					const values = [path, page * PAGE_SPAN, (page + 1) * PAGE_SPAN];
					const rows = (await run.unsafe(pageQuery, values)) as { line: string }[];
					pages[page] = rows.map(row => row.line).join("");
				}
			};
			const helpers: Promise<void>[] = [];
			if (bulk && pages.length > 1) {
				const [exported] = (await leader.unsafe("SELECT pg_export_snapshot() AS id")) as { id: string }[];
				// `SET TRANSACTION SNAPSHOT` takes no bound parameter, so the server's own id is checked first.
				const id = exported?.id ?? "";
				if (!SNAPSHOT_ID_RE.test(id)) throw new Error(`Unexpected PostgreSQL snapshot id ${JSON.stringify(id)}`);
				for (let helper = 1; helper < PAGED_READ_CONNECTIONS; helper++) {
					helpers.push(
						bulk.transaction(async run => {
							await run.unsafe(SNAPSHOT_ISOLATION);
							await run.unsafe(`SET TRANSACTION SNAPSHOT '${id}'`);
							await pull(run);
						}),
					);
				}
			}
			// The snapshot lives as long as this transaction, so every reader settles before it ends.
			const settled = await Promise.allSettled([pull(leader), ...helpers]);
			const failed = settled.find(result => result.status === "rejected");
			if (failed) throw failed.reason;
			body = pages.join("") + file.content;
		});
	} finally {
		await bulk?.end?.();
	}
	return body;
}
