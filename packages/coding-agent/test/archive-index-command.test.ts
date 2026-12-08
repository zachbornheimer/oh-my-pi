import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "bun:test";
import { backfillArchiveBatch } from "../src/archive/archive-index-command";
import { installArchiveIndex } from "../src/archive/archive-index";

it("backfills only a bounded historical batch and resumes with remaining sessions", async () => {
	const db = new PGlite();
	const database = {
		async unsafe(sql: string, values: unknown[] = []) {
			if (!values.length) { await db.exec(sql); return []; }
			return (await db.query(sql, values)).rows;
		},
	};
	try {
		await db.exec("CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));");
		for (let index = 0; index < 9; index++) {
			const id = `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`;
			const storagePath = `/foreign/2026-12-04_${id}.jsonl`;
			const content = JSON.stringify({ type: "session", id, cwd: "/work" }) + "\n";
			await db.query("INSERT INTO omp_session_files VALUES($1,$2,10,$3)", [storagePath, content, index + 1]);
		}
		await installArchiveIndex(database);
		expect(await backfillArchiveBatch(database, 0)).toBe(8);
		expect((await db.query("SELECT count(*)::integer AS count,max(mtime_ms)::integer AS newest FROM omp_archive_coverage")).rows).toEqual([{ count: 8, newest: 8 }]);
		expect(await backfillArchiveBatch(database, 0)).toBe(1);
		expect(await backfillArchiveBatch(database, 0)).toBe(0);
		await expect(backfillArchiveBatch(database, Number.NaN)).rejects.toThrow("since must be an ISO date");
		await expect(backfillArchiveBatch(database, 0, 0)).rejects.toThrow("limit must be an integer from 1 through 8");
	} finally { await db.close(); }
});
