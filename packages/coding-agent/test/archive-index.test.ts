import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "bun:test";
import { installArchiveIndex, backfillArchivePath, backfillArchiveBatch } from "../src/archive/archive-index";

it("indexes existing append rows and keeps appends rewrites and deletes searchable", async () => {
	const db = new PGlite();
	const port = {
		async unsafe(sql: string, values: unknown[] = []) {
			if (!values.length) {
				await db.exec(sql);
				return [];
			}
			return (await db.query(sql, values)).rows;
		},
	};
	const file = "/foreign/session.jsonl";
	const header = JSON.stringify({ type: "session", id: "id", cwd: "/work", timestamp: "2026-12-04T10:00:00Z" }) + "\n";
	const line = (text: string) =>
		JSON.stringify({ type: "message", timestamp: "2026-12-04T10:00:00Z", message: { role: "user", content: text } }) +
		"\n";
	try {
		await db.exec(
			"CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));",
		);
		await db.query("INSERT INTO omp_session_files VALUES($1,'',10,1)", [file]);
		await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2),($1,2,$3)", [
			file,
			header,
			line("rewrite non sequential"),
		]);
		await installArchiveIndex(port);
		await backfillArchivePath(port, file);
		expect((await db.query("SELECT text FROM omp_archive_entries WHERE role='user'")).rows).toEqual([
			{ text: "rewrite non sequential" },
		]);
		await db.query("INSERT INTO omp_session_files_entries VALUES($1,3,$2)", [file, line("next prompt")]);
		expect((await db.query("SELECT text FROM omp_archive_entries WHERE role='user' ORDER BY seq")).rows).toEqual([
			{ text: "rewrite non sequential" },
			{ text: "next prompt" },
		]);
		await db.query("UPDATE omp_session_files_entries SET line=$2 WHERE path=$1 AND seq=2", [
			file,
			line("replacement prompt"),
		]);
		expect((await db.query("SELECT text FROM omp_archive_entries WHERE role='user' ORDER BY seq")).rows).toEqual([
			{ text: "replacement prompt" },
			{ text: "next prompt" },
		]);
		await db.query("DELETE FROM omp_session_files_entries WHERE path=$1 AND seq=3", [file]);
		expect((await db.query("SELECT text FROM omp_archive_entries WHERE role='user'")).rows).toEqual([
			{ text: "replacement prompt" },
		]);
		await db.query("DELETE FROM omp_session_files WHERE path=$1", [file]);
		expect((await db.query("SELECT count(*)::integer AS count FROM omp_archive_entries")).rows).toEqual([
			{ count: 0 },
		]);
		const future = "/foreign/future.jsonl";
		await db.query("INSERT INTO omp_session_files VALUES($1,$2,20,2)", [future, header]);
		await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [future, line("future session")]);
		expect(
			(
				await db.query(
					"SELECT byte_len::integer AS byte_len,mtime_ms::integer AS mtime_ms FROM omp_archive_coverage WHERE path=$1",
					[future],
				)
			).rows,
		).toEqual([{ byte_len: 20, mtime_ms: 2 }]);
		expect((await db.query("SELECT text FROM omp_archive_entries WHERE role='user'")).rows).toEqual([
			{ text: "future session" },
		]);
	} finally {
		await db.close();
	}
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
					if (timeout && sql.includes("WITH locked") && values[0] === old(0))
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
