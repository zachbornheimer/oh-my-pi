import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";
import { sessionFixtureSql } from "./sql-test-table";

const url = process.env.OMP_TEST_SQL_MYSQL_URL;
describe.skipIf(!url)("MySQL migrated append-row storage", () => {
	it("reads beyond group-concat limits and preserves legacy Unicode turns through conditional rewrites", async () => {
		const client = new SQL(url!);
		const table = `resume_mysql_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
		try {
			const storage = await SqlSessionStorage.create({ client, table });
			const body = "header\n" + "x".repeat(65_536) + "\nlast\n";
			await storage.writeText("/migrated", body);
			expect(await storage.readText("/migrated")).toBe(body);
			expect(await storage.readTextSlices("/migrated", 7, 5)).toEqual(["header\n", "last\n"]);
			expect((await storage.readTextPrefixes(["/migrated"], 7)).get("/migrated")).toBe("header\n");
			await client.unsafe(
				sessionFixtureSql("INSERT INTO {table} (path, content, mtime_ms) VALUES (?, ?, 1)", table),
				["/legacy", "héllo\n"],
			);
			await storage.refresh();
			const writer = storage.openWriter("/legacy");
			await writer.append("next\n");
			await writer.close();
			expect(await storage.readText("/legacy")).toBe("héllo\nnext\n");
			await storage.writeTextAtomic("/legacy", "replacement\n", {
				expectedSize: Buffer.byteLength("héllo\nnext\n"),
			});
			expect(await storage.readText("/legacy")).toBe("replacement\n");
		} finally {
			await client.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {entries}", table));
			await client.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {table}", table));
			await client.end();
		}
	});
});
