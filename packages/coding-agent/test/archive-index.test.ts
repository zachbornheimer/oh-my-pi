import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { installArchiveIndex, backfillArchivePath } from "../src/archive/archive-index";
import { backfillArchiveBatch } from "../src/archive/archive-index-command";

const existingSessionPath = "/foreign/session.jsonl";
const header = JSON.stringify({ type: "session", id: "id", cwd: "/work", timestamp: "2026-12-04T10:00:00Z" }) + "\n";
const messageLine = (text: string) => JSON.stringify({
	type: "message", timestamp: "2026-12-04T10:00:00Z", message: { role: "user", content: text },
}) + "\n";
let db: PGlite;
const database = {
	async unsafe(sql: string, values: unknown[] = []) {
		if (!values.length) { await db.exec(sql); return []; }
		return (await db.query(sql, values)).rows;
	},
};
beforeEach(async () => {
	db = new PGlite();
	await db.exec("CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));");
});
afterEach(async () => { await db.close(); });

async function seedExistingSession() {
	await db.query("INSERT INTO omp_session_files VALUES($1,'',10,1)", [existingSessionPath]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2),($1,2,$3)", [existingSessionPath, header, messageLine("existing prompt")]);
}
async function userMessages() {
	return (await db.query("SELECT text FROM omp_archive_entries WHERE role='user' ORDER BY seq,part")).rows;
}

it("backfills existing append rows and marks their current projection covered", async () => {
	await seedExistingSession();
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	expect(await userMessages()).toEqual([{ text: "existing prompt" }]);
	expect((await db.query("SELECT byte_len::integer AS bytes,mtime_ms::integer AS modified,projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ bytes: 10, modified: 1, current: true }]);
});

it("keeps appended and rewritten messages searchable", async () => {
	await seedExistingSession();
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,3,$2)", [existingSessionPath, messageLine("next prompt")]);
	expect(await userMessages()).toEqual([{ text: "existing prompt" }, { text: "next prompt" }]);
	await db.query("UPDATE omp_session_files_entries SET line=$2 WHERE path=$1 AND seq=2", [existingSessionPath, messageLine("replacement prompt")]);
	expect(await userMessages()).toEqual([{ text: "replacement prompt" }, { text: "next prompt" }]);
});

it("removes indexed entries when source rows or whole sessions are deleted", async () => {
	await seedExistingSession();
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.query("DELETE FROM omp_session_files_entries WHERE path=$1 AND seq=2", [existingSessionPath]);
	expect(await userMessages()).toEqual([]);
	await db.query("DELETE FROM omp_session_files WHERE path=$1", [existingSessionPath]);
	expect((await db.query("SELECT count(*)::integer AS count FROM omp_archive_entries")).rows).toEqual([{ count: 0 }]);
	expect((await db.query("SELECT count(*)::integer AS count FROM omp_archive_coverage")).rows).toEqual([{ count: 0 }]);
});

it("indexes future sessions and records coverage without a backfill", async () => {
	await installArchiveIndex(database);
	const newSessionPath = "/foreign/future.jsonl";
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [newSessionPath, header]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [newSessionPath, messageLine("future session")]);
	expect(await userMessages()).toEqual([{ text: "future session" }]);
	expect((await db.query("SELECT byte_len::integer AS byte_len,mtime_ms::integer AS mtime_ms FROM omp_archive_coverage")).rows).toEqual([{ byte_len: 20, mtime_ms: 2 }]);
});

it("indexes JSON regardless of field order, indentation or role position", async () => {
	await installArchiveIndex(database);
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [existingSessionPath, header]);
	const reordered = "  " + JSON.stringify({ timestamp: "2026-12-04T10:00:00Z", message: { content: "reordered prompt", role: "user" }, type: "message" });
	const longPrefix = JSON.stringify({ type: "message", padding: "x".repeat(2048), message: { role: "user", content: "late role prompt" } });
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [existingSessionPath, reordered + "\ninvalid JSON\n" + longPrefix + "\n"]);
	expect(await userMessages()).toEqual([{ text: "reordered prompt" }, { text: "late role prompt" }]);
	expect((await db.query("SELECT part FROM omp_archive_entries WHERE role='user' ORDER BY part")).rows).toEqual([{ part: 1 }, { part: 3 }]);
});

it("repairs incorrect trigger definitions when installation is repeated", async () => {
	await installArchiveIndex(database);
	await db.exec("DROP TRIGGER omp_archive_entry_changed ON omp_session_files_entries; CREATE TRIGGER omp_archive_entry_changed AFTER DELETE ON omp_session_files_entries FOR EACH ROW EXECUTE FUNCTION omp_archive_entry_changed();");
	await installArchiveIndex(database);
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [existingSessionPath, header]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [existingSessionPath, messageLine("repaired trigger")]);
	expect(await userMessages()).toEqual([{ text: "repaired trigger" }]);
});

it("requires explicit backfill after projection changes and preserves current coverage on reinstall", async () => {
	await seedExistingSession();
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.exec("UPDATE omp_archive_coverage SET projection_version=0");
	await installArchiveIndex(database);
	expect((await db.query("SELECT projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ current: false }]);
	await backfillArchivePath(database, existingSessionPath);
	await installArchiveIndex(database);
	expect((await db.query("SELECT projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ current: true }]);
	expect(await userMessages()).toEqual([{ text: "existing prompt" }]);
});

for (const timeout of [false, true]) {
	it(
		timeout
			? "advances historical coverage past a timed-out transcript"
			: "covers historical backlog despite newer arrivals",
		async () => {
			const db = new PGlite();
			const old = (index: number) =>
				`/foreign/2026-12-04_00000000-0000-0000-0000-${String(index).padStart(12, "0")}.jsonl`;
			const header =
				JSON.stringify({ type: "session", id: "old", cwd: "/work", timestamp: "2026-12-04T10:00:00Z" }) + "\n";
			const port = {
				async unsafe(sql: string, values: unknown[] = []) {
					if (timeout && sql.includes("omp_archive_backfill") && values[0] === old(0))
						throw Object.assign(new Error("statement timeout"), { code: "57014" });
					if (!values.length) {
						await db.exec(sql);
						return [];
					}
					return (await db.query(sql, values)).rows;
				},
			};
			try {
				await db.exec(
					"CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));",
				);
				for (let i = 0; i < 3; i++)
					await db.query("INSERT INTO omp_session_files VALUES($1,$2,10,$3)", [old(i), header, i + 1]);
				await installArchiveIndex(port);
				for (let tick = 0; tick < 3; tick++) {
					const fresh = `/new/2026-12-06_00000000-0000-0000-0000-${String(tick).padStart(12, "0")}.jsonl`;
					await db.query("INSERT INTO omp_session_files VALUES($1,$2,10,$3)", [fresh, header, 100 + tick]);
					await db.query("DELETE FROM omp_archive_coverage WHERE path=$1", [fresh]);
					await backfillArchiveBatch(port, 0, 1);
				}
				const covered = (
					await db.query<{ path: string }>("SELECT path FROM omp_archive_coverage ORDER BY path")
				).rows.map(row => row.path);
				expect(covered).toContain(old(1));
				expect(covered).toContain(old(2));
				if (timeout) expect(covered).not.toContain(old(0));
				else expect(covered).toContain(old(0));
			} finally {
				await db.close();
			}
		},
	);
}
