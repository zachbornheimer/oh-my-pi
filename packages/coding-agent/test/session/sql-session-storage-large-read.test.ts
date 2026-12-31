import { describe, expect, it } from "bun:test";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { sqliteFixture } from "./sql-session-storage-fixture";
import { sessionFixtureSql } from "./sql-test-table";

const fixture = sqliteFixture();
const url = process.env.OMP_TEST_SQL_POSTGRES_URL;

// Just over the 64 MiB ceiling, in enough rows to span several ranges; numbered so a lost, repeated or
// reordered row changes the body.
const lines = Array.from({ length: 700 }, (_, i) => `${i}:${"x".repeat(100 * 1024)}\n`);
const bodyHash = Bun.hash(lines.join(""));

/** Forwards to `sql`, recording the largest single text value the database handed back. */
function measuringClient(sql: SQL) {
	const largest = { value: 0 };
	const measure = async (run: SQL, query: string, values?: unknown[]) => {
		const rows = await run.unsafe(query, values);
		for (const row of rows) {
			for (const value of Object.values(row as object)) {
				if (typeof value === "string") largest.value = Math.max(largest.value, value.length);
			}
		}
		return rows;
	};
	const client: SqlSessionStorageClient = {
		options: { adapter: "sqlite" },
		unsafe: (query, values) => measure(sql, query, values),
		transaction: callback =>
			sql.begin(async tx => callback({ unsafe: (query, values) => measure(tx as unknown as SQL, query, values) })),
	};
	return { client, largest };
}

// PostgreSQL cannot build one text value past its allocation limit, so a large transcript has to arrive in pieces.
describe("SQL session storage reading a large transcript", () => {
	it("returns every row in order without the database assembling the whole body", async () => {
		const { client, largest } = measuringClient(fixture.newClient());
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/large.jsonl", lines.join(""));

		const read = await storage.readText("/s/large.jsonl");

		expect(Bun.hash(read)).toBe(bodyHash);
		expect(largest.value).toBeLessThan(1024 * 1024);
	}, 30_000);

	it("compares a large transcript without the database assembling it either", async () => {
		const { client, largest } = measuringClient(fixture.newClient());
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/large.jsonl", lines.join(""));

		expect(await storage.matchesText("/s/large.jsonl", lines)).toBe(true);
		expect(await storage.matchesText("/s/large.jsonl", lines.slice(1))).toBe(false);
		expect(largest.value).toBeLessThan(1024 * 1024);
	}, 30_000);

	it.skipIf(!url)(
		"splits a PostgreSQL read across one snapshot that a concurrent rewrite cannot change",
		async () => {
			const client = new SQL(url!, { max: 2 });
			const table = `large_pg_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
			const snapshots: number[] = [];
			try {
				const openBulkReader = (): SqlSessionStorageClient => {
					const bulk = new SQL(url!, { max: 8 });
					return {
						options: bulk.options,
						end: () => bulk.end(),
						unsafe: (query, values) => bulk.unsafe(query, values),
						transaction: callback =>
							bulk.begin(async tx =>
								callback({
									async unsafe(query, values) {
										const rows = await tx.unsafe(query, values);
										// Another writer rewrites a later row as soon as the snapshot exists.
										if (query.includes("pg_export_snapshot")) {
											snapshots.push(1);
											await client.unsafe(
												sessionFixtureSql("UPDATE {entries} SET line = 'rewritten' WHERE seq = 600", table),
											);
										}
										return rows;
									},
								}),
							),
					};
				};
				const storage = await SqlSessionStorage.create({ client, table, openBulkReader });
				await storage.writeText("/large", lines.join(""));

				expect(Bun.hash(await storage.readText("/large"))).toBe(bodyHash);
				expect(snapshots).toHaveLength(1);
			} finally {
				await client.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {entries}", table));
				await client.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {table}", table));
				await client.end();
			}
		},
		60_000,
	);
});
