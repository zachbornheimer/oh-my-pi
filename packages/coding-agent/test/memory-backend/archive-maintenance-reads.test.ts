import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { archiveBackfill, archiveParseTranscript } from "../../src/memory-backend/archive/backfill";
import { type ArchiveClient, openArchiveClient } from "../../src/memory-backend/archive/client";
import { archiveConsolidateFacts } from "../../src/memory-backend/archive/consolidate";
import { archiveChunksOf } from "../../src/memory-backend/archive/retain";

type Read = { text: string; limitMs: number; rows: number };

/** Runs `body` against a real client whose `Bun.SQL` is PGlite, recording each statement's server limit and size. */
async function onStore(seed: string, body: (client: ArchiveClient, db: PGlite) => Promise<void>): Promise<Read[]> {
	const db = new PGlite();
	await db.exec(`
		create table public.memory_chunks (id text primary key, kind text, source text, session_path text,
			repository text, scope text, occurred_at timestamptz, chunk_index int, body text, embedding text);
		create table public.omp_session_files (path text primary key, content text not null default '',
			mtime_ms bigint not null, next_seq bigint not null default 1);
		create table public.omp_session_files_entries (path text, seq bigint, line text, byte_len bigint,
			primary key (path, seq));
		${seed}`);
	const reads: Read[] = [];
	const bun = Bun as unknown as { SQL: unknown };
	const realSql = bun.SQL;
	bun.SQL = class {
		async begin(run: (tx: { unsafe: (text: string, values?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) {
			let limitMs = Number.POSITIVE_INFINITY;
			return run({
				unsafe: async (text, values = []) => {
					const limit = /^set local statement_timeout = (\d+)$/.exec(text);
					if (limit) {
						limitMs = Number(limit[1]);
						return [];
					}
					const { rows } = await db.query(text, values);
					reads.push({ text, limitMs, rows: rows.length });
					return rows;
				},
			});
		}
	};
	try {
		await body(openArchiveClient({ env: { SESSIONS_DB_URL: "postgres://store.invalid/db" } }), db);
	} finally {
		bun.SQL = realSql;
		await db.close();
	}
	return reads;
}

/** No statement may run past 30 s on the server, and none may return an unbounded result. */
function expectBounded(reads: Read[]): void {
	expect(reads.length).toBeGreaterThan(0);
	expect(reads.filter(read => !(read.limitMs > 0 && read.limitMs <= 30_000))).toEqual([]);
	expect(reads.filter(read => read.rows > 500)).toEqual([]);
}

describe("archive maintenance reads", () => {
	it("compares every embedded fact exactly once across pages that split equal timestamps", async () => {
		// 1201 facts, three to a timestamp. Zero vectors link to nothing; each marked pair straddles a page edge,
		// and a fact read twice would add an edge with itself.
		const seed = `insert into public.memory_chunks (id, kind, occurred_at, embedding)
			select 'f' || lpad(i::text, 5, '0'), 'fact', timestamptz '2026-01-01' + (i / 3) * interval '1 microsecond',
				case when i in (0, 1200) then '[1,0]' when i in (499, 500) then '[0,1]' else '[0,0]' end
			  from generate_series(0, 1200) i`;
		let edges: unknown;
		const reads = await onStore(seed, async client => {
			const report = await archiveConsolidateFacts({
				client,
				dryRun: true,
				maxClusters: 0,
				embed: async () => undefined,
				combine: async () => undefined,
			});
			edges = [report.edgesFound, report.clustersFound];
		});

		expect(edges).toEqual([2, 2]);
		expectBounded(reads);
	});

	it("embeds every unembedded fact exactly once, a page at a time", async () => {
		const seed = `insert into public.memory_chunks (id, kind, occurred_at, body)
			select 'u' || lpad(i::text, 5, '0'), 'fact', timestamptz '2026-01-01' + (i / 3) * interval '1 microsecond', 'body ' || i
			  from generate_series(0, 1200) i`;
		const embedded: string[] = [];
		const reads = await onStore(seed, async client => {
			await archiveConsolidateFacts({
				client,
				maxClusters: 0,
				combine: async () => undefined,
				embed: async body => {
					embedded.push(body);
					return undefined;
				},
			});
		});

		expect([embedded.length, new Set(embedded).size]).toEqual([1201, 1201]);
		expectBounded(reads);
	});
	it("lists every stale transcript newest first and loads each one whole", async () => {
		const header = JSON.stringify({ type: "session", id: "s", cwd: "/h/Developer/Personal/x" });
		const message = (i: number, text: string) =>
			JSON.stringify({
				type: "message",
				id: `m${i}`,
				timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
				message: { role: "user", content: text },
			});
		// More entries than one page holds, with a run of lines too large to travel together.
		const lines = [
			header,
			...Array.from({ length: 1100 }, (_, i) =>
				message(i, i >= 600 && i < 606 ? "long line ".repeat(100_000) : `turn ${i}`),
			),
		].map(line => `${line}\n`);
		// Longer than one slice, with characters outside the BMP so a slice offset counted in the wrong unit shows.
		const legacy = `${header}\n${message(0, "𝔸 legacy turn ".repeat(320_000))}\n`;
		const long = "/h/s/t0007.jsonl";
		const old = "/h/s/t1100.jsonl";

		const seen: string[] = [];
		let listed = 0;
		let chunks = 0;
		// 1201 transcripts; all but the long and the legacy one are already chunked past their last write.
		const seed = `
			insert into public.omp_session_files (path, mtime_ms)
				select '/h/s/t' || lpad(i::text, 4, '0') || '.jsonl', 1000 from generate_series(0, 1200) i;
			insert into public.memory_chunks (id, kind, session_path, occurred_at)
				select path, 'chunk', path, timestamptz '2026-01-01' from public.omp_session_files
				 where path not in ('${long}', '${old}')`;
		const reads = await onStore(seed, async (client, db) => {
			await db.query("update public.omp_session_files set mtime_ms = 3000, next_seq = $2 where path = $1", [
				long,
				lines.length + 1,
			]);
			await db.query("update public.omp_session_files set mtime_ms = 2000, content = $2 where path = $1", [
				old,
				legacy,
			]);
			await db.query(
				`insert into public.omp_session_files_entries (path, seq, line, byte_len)
				 select $1, seq, line, octet_length(line)
				   from unnest($2::text[]) with ordinality as entry(line, seq)`,
				[long, lines],
			);
			const report = await archiveBackfill({
				client,
				home: "/h",
				dryRun: true,
				onTranscript: line => seen.push(line),
			});
			listed = report.listed;
			chunks = report.chunks;
		});

		const chunksOf = (content: string) => archiveChunksOf(archiveParseTranscript(content).messages).length;
		expect(listed).toBe(2);
		expect(seen).toEqual([`would    ${chunksOf(lines.join(""))} ${long}`, `would    ${chunksOf(legacy)} ${old}`]);
		expect(chunks).toBe(chunksOf(lines.join("")) + chunksOf(legacy));
		expectBounded(reads);
	}, 30_000);

	it("writes nothing from a transcript that changes between its pages", async () => {
		const path = "/h/s/live.jsonl";
		const seed = `
			insert into public.omp_session_files (path, mtime_ms, next_seq) values ('${path}', 1000, 2);
			insert into public.omp_session_files_entries values ('${path}', 1, '{}', 2)`;
		let outcome: unknown;
		await onStore(seed, async (client, db) => {
			const report = await archiveBackfill({
				client: {
					...client,
					query: async <T>(text: string, values?: readonly unknown[]) => {
						const rows = await client.query<T>(text, values);
						if (text.includes("omp_session_files_entries")) {
							await db.query("update public.omp_session_files set mtime_ms = mtime_ms + 1");
						}
						return rows;
					},
				},
				home: "/h",
			});
			outcome = [report.failed, report.chunks];
		});

		expect(outcome).toEqual([1, 0]);
	});
});
