import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "bun:test";
import { installArchiveIndex, backfillArchivePath } from "../src/archive/archive-index";
import type { ArchiveDatabase } from "../src/archive/archive-database";

const existingSessionPath = "/foreign/session.jsonl";
const header = JSON.stringify({ type: "session", id: "id", cwd: "/work", timestamp: "2026-12-04T10:00:00Z" }) + "\n";
const messageLine = (text: string) => JSON.stringify({
	type: "message", timestamp: "2026-12-04T10:00:00Z", message: { role: "user", content: text },
}) + "\n";

async function withArchiveFixture(run: (db: PGlite, database: ArchiveDatabase) => Promise<void>) {
	const db = new PGlite();
	const database: ArchiveDatabase = {
		async unsafe(sql: string, values: unknown[] = []) {
			if (!values.length) { await db.exec(sql); return []; }
			return (await db.query(sql, values)).rows;
		},
	};
	try {
		await db.exec("CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));");
		await run(db, database);
	} finally { await db.close(); }
}

async function seedExistingSession(db: PGlite) {
	await db.query("INSERT INTO omp_session_files VALUES($1,'',10,1)", [existingSessionPath]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2),($1,2,$3)", [existingSessionPath, header, messageLine("existing prompt")]);
}
async function userMessages(db: PGlite) {
	return (await db.query("SELECT text FROM omp_archive_entries WHERE role='user' ORDER BY seq,part")).rows;
}

it("backfills existing append rows and marks their current projection covered", () => withArchiveFixture(async (db, database) => {
	await seedExistingSession(db);
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	expect(await userMessages(db)).toEqual([{ text: "existing prompt" }]);
	expect((await db.query("SELECT byte_len::integer AS bytes,mtime_ms::integer AS modified,projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ bytes: 10, modified: 1, current: true }]);
}));

it("keeps appended and rewritten messages searchable", () => withArchiveFixture(async (db, database) => {
	await seedExistingSession(db);
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,3,$2)", [existingSessionPath, messageLine("next prompt")]);
	expect(await userMessages(db)).toEqual([{ text: "existing prompt" }, { text: "next prompt" }]);
	await db.query("UPDATE omp_session_files_entries SET line=$2 WHERE path=$1 AND seq=2", [existingSessionPath, messageLine("replacement prompt")]);
	expect(await userMessages(db)).toEqual([{ text: "replacement prompt" }, { text: "next prompt" }]);
}));

it("removes indexed entries when source rows or whole sessions are deleted", () => withArchiveFixture(async (db, database) => {
	await seedExistingSession(db);
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.query("DELETE FROM omp_session_files_entries WHERE path=$1 AND seq=2", [existingSessionPath]);
	expect(await userMessages(db)).toEqual([]);
	await db.query("DELETE FROM omp_session_files WHERE path=$1", [existingSessionPath]);
	expect((await db.query("SELECT count(*)::integer AS count FROM omp_archive_entries")).rows).toEqual([{ count: 0 }]);
	expect((await db.query("SELECT count(*)::integer AS count FROM omp_archive_coverage")).rows).toEqual([{ count: 0 }]);
}));

it("indexes future sessions and records coverage without a backfill", () => withArchiveFixture(async (db, database) => {
	await installArchiveIndex(database);
	const newSessionPath = "/foreign/future.jsonl";
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [newSessionPath, header]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [newSessionPath, messageLine("future session")]);
	expect(await userMessages(db)).toEqual([{ text: "future session" }]);
	expect((await db.query("SELECT byte_len::integer AS byte_len,mtime_ms::integer AS mtime_ms FROM omp_archive_coverage")).rows).toEqual([{ byte_len: 20, mtime_ms: 2 }]);
}));

it("indexes JSON regardless of field order, indentation or role position", () => withArchiveFixture(async (db, database) => {
	await installArchiveIndex(database);
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [existingSessionPath, header]);
	const reordered = "  " + JSON.stringify({ timestamp: "2026-12-04T10:00:00Z", message: { content: "reordered prompt", role: "user" }, type: "message" });
	const longPrefix = JSON.stringify({ type: "message", padding: "x".repeat(2048), message: { role: "user", content: "late role prompt" } });
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [existingSessionPath, reordered + "\ninvalid JSON\n" + longPrefix + "\n"]);
	expect(await userMessages(db)).toEqual([{ text: "reordered prompt" }, { text: "late role prompt" }]);
	expect((await db.query("SELECT part FROM omp_archive_entries WHERE role='user' ORDER BY part")).rows).toEqual([{ part: 1 }, { part: 3 }]);
}));

it("repairs incorrect trigger definitions when installation is repeated", () => withArchiveFixture(async (db, database) => {
	await installArchiveIndex(database);
	await db.exec("DROP TRIGGER omp_archive_entry_changed ON omp_session_files_entries; CREATE TRIGGER omp_archive_entry_changed AFTER DELETE ON omp_session_files_entries FOR EACH ROW EXECUTE FUNCTION omp_archive_entry_changed();");
	await installArchiveIndex(database);
	await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [existingSessionPath, header]);
	await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [existingSessionPath, messageLine("repaired trigger")]);
	expect(await userMessages(db)).toEqual([{ text: "repaired trigger" }]);
}));

it("requires explicit backfill after projection changes and preserves current coverage on reinstall", () => withArchiveFixture(async (db, database) => {
	await seedExistingSession(db);
	await installArchiveIndex(database);
	await backfillArchivePath(database, existingSessionPath);
	await db.exec("UPDATE omp_archive_coverage SET projection_version=0");
	await installArchiveIndex(database);
	expect((await db.query("SELECT projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ current: false }]);
	await backfillArchivePath(database, existingSessionPath);
	await installArchiveIndex(database);
	expect((await db.query("SELECT projection_version=public.omp_archive_projection_version() AS current FROM omp_archive_coverage")).rows).toEqual([{ current: true }]);
	expect(await userMessages(db)).toEqual([{ text: "existing prompt" }]);
}));
