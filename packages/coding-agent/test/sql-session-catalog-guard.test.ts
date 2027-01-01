import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	listAllSessions,
	listAllSessionsForPicker,
	listSessionFiles,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	resetSessionStorageForTesting,
	resolveSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const ROWS = 50_000;
const PER_PROJECT = 100;
const BUDGET = { maxRows: 2_000, maxBytes: 1_000_000 };
const root = getSessionsDir();
const projectDir = (n: number) => path.join(root, `guard-p${String(n).padStart(3, "0")}`);
const sessionId = (i: number) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;

interface Query {
	sql: string;
	rows: number;
	bytes: number;
	ms: number;
}

const db = new SQL("sqlite::memory:");
const queries: Query[] = [];
const client: SqlSessionStorageClient = {
	options: db.options as SqlSessionStorageClient["options"],
	async unsafe(sql: string, values?: unknown[]) {
		const started = performance.now();
		const result = await db.unsafe(sql, values);
		queries.push({
			sql,
			rows: result.length,
			bytes: Buffer.byteLength(JSON.stringify(result)),
			ms: performance.now() - started,
		});
		return result;
	},
	transaction: callback => db.begin(tx => callback(tx as unknown as SqlSessionStorageClient)),
};

/** Catalog reads are the only queries that select the metadata projection from the sessions table. */
const catalogReads = () => queries.filter(q => q.sql.startsWith("SELECT path, mtime_ms"));
const open = (project: number | undefined, guarded = true) =>
	SqlSessionStorage.create({
		client,
		...(project === undefined ? {} : { startupIndexDir: projectDir(project) }),
		...(guarded ? { catalogBudget: BUDGET } : {}),
	});

beforeAll(async () => {
	await SqlSessionStorage.create({ client, startupIndexDir: projectDir(999) });
	// Even rows keep legacy inline content; odd rows keep an appended entry. Both carry multi-byte UTF-8.
	await db.unsafe(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1}),
		s(i, path, line) AS (SELECT i,
			printf('%s/guard-p%03d/2026-01-01T00-00-00-000Z_%08d-0000-4000-8000-000000000000.jsonl', ?, i / ${PER_PROJECT}, i),
			printf('{"type":"session","version":3,"id":"%08d-0000-4000-8000-000000000000","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/é日本"}', i) || char(10)
			FROM n)
		INSERT INTO omp_session_files (path, content, mtime_ms, byte_len, next_seq)
		SELECT path, CASE WHEN i % 2 = 0 THEN line ELSE '' END, i + 1,
			CASE WHEN i % 2 = 0 THEN length(CAST(line AS blob)) - length(line) ELSE length(CAST(line AS blob)) END,
			CASE WHEN i % 2 = 0 THEN 1 ELSE 2 END FROM s`,
		[root],
	);
	await db.unsafe(
		`INSERT INTO omp_session_files_entries (path, seq, line, byte_len)
		SELECT path, 1, printf('{"type":"session","version":3,"id":"%s","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/w/é日本"}',
			substr(path, length(path) - 41, 36)) || char(10), byte_len
		FROM omp_session_files WHERE content = ''`,
	);
}, 60_000);

afterAll(() => db.close());

describe("SQL session catalog guard", () => {
	it("rejects an unbounded catalog scan before dispatching it", async () => {
		queries.length = 0;
		await expect(open(undefined)).rejects.toMatchObject({ code: "SESSION_CATALOG_UNBOUNDED" });
		expect(catalogReads()).toHaveLength(0);
	});

	it("starts up and resumes an old session of another project by exact id without a full scan", async () => {
		queries.length = 0;
		const storage = await open(7);
		for (const i of [20_000, 20_001]) {
			const match = await resolveResumableSession(sessionId(i), "/w", projectDir(7), storage, {
				allowGlobalFallback: true,
			});
			expect(match?.session.id).toBe(sessionId(i));
		}
		expect(catalogReads().map(q => q.rows)).toEqual([PER_PROJECT, 1, 1]);
	});

	it("fails a narrowed load that exceeds the row budget instead of returning part of it", async () => {
		const storage = await open(7);
		queries.length = 0;
		await expect(storage.ensureIndexed({ nameContains: "guard-p" })).rejects.toMatchObject({
			code: "SESSION_CATALOG_BUDGET",
		});
		expect(catalogReads().map(q => q.rows)).toEqual([BUDGET.maxRows + 1]);
		expect(storage.listFilesSync(projectDir(200), "*.jsonl")).toEqual([]);
	});

	it("surfaces the rejection from all-project listings instead of an empty catalog", async () => {
		const storage = await open(7);
		const rejected = { code: "SESSION_CATALOG_UNBOUNDED" };
		await expect(listAllSessions(storage)).rejects.toMatchObject(rejected);
		await expect(
			resolveResumableSession("no-such-session", "/w", projectDir(7), storage, { allowGlobalFallback: true }),
		).rejects.toMatchObject(rejected);
	});

	it("fails a load past the byte budget", async () => {
		await expect(
			SqlSessionStorage.create({
				client,
				startupIndexDir: projectDir(7),
				catalogBudget: { maxRows: BUDGET.maxRows, maxBytes: 1_000 },
			}),
		).rejects.toMatchObject({ code: "SESSION_CATALOG_BUDGET" });
	});

	it("keeps another writer's late lower-clock commit, rename and delete correct under the guard", async () => {
		const reader = await open(7);
		const writer = await open(7);
		const file = (name: string) => path.join(projectDir(7), `${name}.jsonl`);
		const body = '{"type":"session","cwd":"é日本"}\n';
		await writer.writeText(file("late"), body);
		// Older than every row the reader already holds: a cursor over mtime would miss it.
		await db.unsafe("UPDATE omp_session_files SET mtime_ms = 0 WHERE path = ?", [file("late")]);
		await reader.refresh();
		expect(reader.statSync(file("late")).size).toBe(Buffer.byteLength(body));
		expect(await reader.readText(file("late"))).toBe(body);

		await writer.rename(file("late"), file("moved"));
		await reader.refresh();
		expect([reader.existsSync(file("late")), reader.existsSync(file("moved"))]).toEqual([false, true]);

		await expect(reader.writeTextAtomic(file("moved"), `${body}stale\n`, { expectedSize: 1 })).rejects.toThrow();
		await reader.writeTextAtomic(file("moved"), `${body}next\n`, { expectedSize: Buffer.byteLength(body) });
		await writer.refresh();
		expect(writer.statSync(file("moved")).size).toBe(Buffer.byteLength(`${body}next\n`));

		await writer.unlink(file("moved"));
		await reader.refresh();
		expect(reader.existsSync(file("moved"))).toBe(false);
	});
	it("keeps both writers' concurrent appends and their exact UTF-8 size under the guard", async () => {
		const file = path.join(projectDir(7), "shared.jsonl");
		const header = '{"type":"session","cwd":"é日本"}\n';
		const first = await open(7);
		await first.writeText(file, header);
		const second = await open(7);
		const writers = [first, second].map(storage => storage.openWriter(file, { flags: "a" }));
		const lines = Array.from({ length: 20 }, (_, i) => `{"n":${i},"text":"ü🎼"}\n`);
		await Promise.all(lines.map((line, i) => writers[i % 2]!.append(line)));
		for (const writer of writers) await writer.close();

		const reader = await open(7);
		const stored = await reader.readText(file);
		expect(stored.split("\n").sort()).toEqual([header, ...lines].join("").split("\n").sort());
		expect(reader.statSync(file).size).toBe(Buffer.byteLength([header, ...lines].join("")));
		// A replace sized from before the other writer's appends must not drop them.
		await expect(reader.writeTextAtomic(file, header, { expectedSize: Buffer.byteLength(header) })).rejects.toThrow();
		expect(await reader.readText(file)).toBe(stored);
		await reader.unlink(file);
	});

	it("pages all projects newest first under one cumulative budget", async () => {
		// The picker hides header-only stubs, so the newest rows need a title to be listed.
		await db.unsafe(
			"UPDATE omp_session_files SET title = 'synthetic', title_source = 'user', title_updated_at = '2026-01-01T00:00:00.000Z' WHERE mtime_ms > ?",
			[ROWS - 2_500],
		);
		const storage = await open(7);
		queries.length = 0;
		const first = await listAllSessionsForPicker(storage, new Set());
		const second = await first.nextPage!();
		const ids = [...first.sessions, ...second.sessions].map(session => session.id);
		expect(ids).toEqual(Array.from({ length: 400 }, (_, i) => sessionId(ROWS - 1 - i)));
		const reads = catalogReads();
		expect(reads.map(q => q.rows)).toEqual([201, 201]);
		console.log("picker page", JSON.stringify({ rows: reads[0]!.rows, bytes: reads[0]!.bytes, ms: Math.round(reads[0]!.ms) }));

		// The budget spans the pages: 2,000 rows are ten pages, and the eleventh is refused before dispatch.
		let page = second;
		for (let n = 2; n < 10; n++) page = await page.nextPage!();
		queries.length = 0;
		await expect(page.nextPage!()).rejects.toMatchObject({ code: "SESSION_CATALOG_BUDGET" });
		expect(catalogReads()).toHaveLength(0);
	}, 60_000);

	it("pages past equal timestamps without losing or repeating a row", async () => {
		const storage = await open(7);
		const root2 = path.join(root, "..", "guard-ties");
		const files = Array.from({ length: 5 }, (_, i) => path.join(root2, "p", `${i}_t.jsonl`));
		for (const file of files) await storage.writeText(file, "{}\n");
		await db.unsafe("UPDATE omp_session_files SET mtime_ms = 5 WHERE instr(path, 'guard-ties') > 0");
		const pages = (await open(7)).catalogPager(root2, 2)!;
		const seen: string[] = [];
		for (let done = false; !done; ) {
			const next = await pages();
			seen.push(...next.items);
			done = next.done;
		}
		expect(seen).toEqual([...files].reverse());
		for (const file of files) await storage.unlink(file);
	});

	it("lists the whole catalog only on the maintenance path, and only in pages", async () => {
		const storage = await open(7);
		queries.length = 0;
		const files = await listSessionFiles(root, storage);
		expect(files.length).toBeGreaterThanOrEqual(ROWS);
		expect(Math.max(...catalogReads().map(q => q.rows))).toBe(201);
		// An export budget never turns paging on for a store without the guard.
		expect((await open(7, false)).catalogPager(root, 200, { maxRows: 1, maxBytes: 1 })).toBeUndefined();
	}, 120_000);

	it("enables the guard on the ordinary store only when OMP_SESSION_CATALOG_GUARD=1", async () => {
		const saved = { url: process.env.SESSIONS_DB_URL, guard: process.env.OMP_SESSION_CATALOG_GUARD };
		try {
			process.env.SESSIONS_DB_URL = "sqlite::memory:";
			for (const guard of ["0", "1"]) {
				process.env.OMP_SESSION_CATALOG_GUARD = guard;
				resetSessionStorageForTesting();
				const storage = await resolveSessionStorage();
				const all = listAllSessions(storage);
				if (guard === "1") await expect(all).rejects.toMatchObject({ code: "SESSION_CATALOG_UNBOUNDED" });
				else expect(await all).toEqual([]);
			}
		} finally {
			if (saved.url === undefined) delete process.env.SESSIONS_DB_URL;
			else process.env.SESSIONS_DB_URL = saved.url;
			if (saved.guard === undefined) delete process.env.OMP_SESSION_CATALOG_GUARD;
			else process.env.OMP_SESSION_CATALOG_GUARD = saved.guard;
			resetSessionStorageForTesting();
		}
	});
	it("leaves the unguarded store unchanged and records both costs", async () => {
		const measure = async (project: number | undefined, guarded: boolean) => {
			const runs: number[] = [];
			queries.length = 0;
			for (let n = 0; n < 20; n++) {
				const started = performance.now();
				await open(project, guarded);
				runs.push(performance.now() - started);
			}
			const reads = catalogReads();
			return {
				rows: reads[0]!.rows,
				bytes: reads[0]!.bytes,
				queries: queries.length / 20,
				p95Ms: Math.round(runs.sort((a, b) => a - b)[18]!),
			};
		};
		const before = await measure(undefined, false);
		const after = await measure(7, true);
		console.log("startup", JSON.stringify({ fullCatalog: before, guardedProject: after }));
		expect(before.rows).toBe(ROWS);
		expect(after.rows).toBe(PER_PROJECT);
	}, 120_000);
});
