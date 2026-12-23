import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { expect, it } from "bun:test";
import { installArchiveIndex, installArchiveTextIndex } from "../src/archive/archive-index";

const validity =
	"SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='omp_archive_entries_text_trgm'";

it("installs a valid trigram index outside a transaction, idempotently, replacing an invalid leftover", async () => {
	const db = new PGlite({ extensions: { pg_trgm } });
	const port = {
		async unsafe(sql: string, values: unknown[] = []) {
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
		await installArchiveIndex(port);
		await installArchiveTextIndex(port);
		expect((await db.query(validity)).rows).toEqual([{ valid: true }]);

		await installArchiveTextIndex(port);
		expect((await db.query(validity)).rows).toEqual([{ valid: true }]);

		await db.exec(
			"UPDATE pg_index SET indisvalid=false WHERE indexrelid='public.omp_archive_entries_text_trgm'::regclass",
		);
		expect((await db.query(validity)).rows).toEqual([{ valid: false }]);
		await installArchiveTextIndex(port);
		expect((await db.query(validity)).rows).toEqual([{ valid: true }]);

		await db.query("INSERT INTO omp_session_files VALUES($1,'',1,1)", ["/s.jsonl"]);
		await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [
			"/s.jsonl",
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-23T10:00:00Z",
				message: { role: "user", content: "neon is the authoritative source" },
			}),
		]);
		expect((await db.query("SELECT role FROM omp_archive_entries WHERE text ILIKE '%AUTHORITATIVE%'")).rows).toEqual([
			{ role: "user" },
		]);
	} finally {
		await db.close();
	}
});
