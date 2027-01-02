import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import * as path from "node:path";
import { SqlSessionStorage, type SqlSessionStorageClient } from "../src/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";

it("pages PostgreSQL sibling scopes with pinned priority, ties and one shared budget", async () => {
	const db = new PGlite();
	const client: SqlSessionStorageClient = {
		options: { adapter: "postgres" },
		unsafe: async (query, values) => (await db.query(query, values)).rows,
		transaction: callback =>
			db.transaction(tx => callback({ unsafe: async (query, values) => (await tx.query(query, values)).rows })),
	};
	try {
		const root = path.join(getSessionsDir(), "pg-pager");
		const dirs = [path.join(root, "a"), path.join(root, "b")];
		const storage = await SqlSessionStorage.create({
			client,
			startupIndexDir: dirs[0],
			catalogBudget: { maxRows: 5, maxBytes: 100_000 },
		});
		const ids = Array.from({ length: 6 }, (_, n) =>
			n === 0 ? "short-id" : `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
		);
		const files = ids.map((id, i) => path.join(dirs[i % 2]!, `2026-01-01T00-00-00-000Z_${id}.jsonl`));
		for (const file of files) await storage.writeText(file, "é日本\n");
		await db.query("UPDATE omp_session_files SET mtime_ms = 1");
		const pages = storage.catalogPager(root, 2, undefined, "directory", { directories: dirs, pinnedIds: [ids[0]!] })!;
		const first = await pages();
		expect(first.items[0]).toBe(files[0]);
		const second = await pages();
		const third = await pages();
		expect([...first.items, ...second.items, ...third.items]).toHaveLength(5);
		expect(new Set([...first.items, ...second.items, ...third.items]).size).toBe(5);
		expect(third.done).toBe(false);
		await expect(pages()).rejects.toMatchObject({ code: "SESSION_CATALOG_BUDGET" });
	} finally {
		await db.close();
	}
}, 20_000);
