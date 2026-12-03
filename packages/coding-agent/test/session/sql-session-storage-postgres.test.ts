import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
describe.skipIf(!url)("PostgreSQL append-row session storage", () => {
	it("reads migrated byte windows, batched prefixes and lazy legacy appends with exact Unicode byte sizes", async () => {
		const client = new SQL(url!);
		const table = `resume_pg_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
		try {
			const storage = await SqlSessionStorage.create({ client, table });
			const body = "header\n" + "x".repeat(65_536) + "\nlast\n";
			await storage.writeText("/migrated", body);
			const reloaded = await SqlSessionStorage.create({ client, table, createTable: false });
			expect(reloaded.statSync("/migrated").size).toBe(Buffer.byteLength(body));
			expect(await reloaded.readTextSlices("/migrated", 7, 5)).toEqual(["header\n", "last\n"]);
			expect((await reloaded.readTextPrefixes(["/migrated", "/missing"], 7)).get("/migrated")).toBe("header\n");
			expect(await reloaded.readText("/migrated")).toBe(body);
			await client.unsafe(`INSERT INTO ${table} (path, content, mtime_ms) VALUES ($1, $2, 1)`, [
				"/legacy",
				"héllo\n",
			]);
			await reloaded.refresh();
			expect(reloaded.statSync("/legacy").size).toBe(Buffer.byteLength("héllo\n"));
			const writer = reloaded.openWriter("/legacy");
			await writer.append("next\n");
			await writer.close();
			expect(await reloaded.readText("/legacy")).toBe("héllo\nnext\n");
			expect((await client.unsafe(`SELECT content FROM ${table} WHERE path = $1`, ["/legacy"]))[0]).toEqual({
				content: "",
			});
		} finally {
			await client.unsafe(`DROP TABLE IF EXISTS ${table}_entries`);
			await client.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await client.end();
		}
	});

	it("serializes concurrent first appends of a legacy transcript and atomically moves then removes its entries", async () => {
		const client = new SQL(url!);
		const table = `resume_pg_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
		try {
			const first = await SqlSessionStorage.create({ client, table });
			await client.unsafe(`INSERT INTO ${table} (path, content, mtime_ms) VALUES ($1, $2, 1)`, [
				"/shared",
				"seed\n",
			]);
			await first.refresh();
			const second = await SqlSessionStorage.create({ client, table, createTable: false });
			const writers = [first.openWriter("/shared"), second.openWriter("/shared")];
			await Promise.all(writers.map((writer, i) => writer.append(`peer-${i}\n`)));
			await Promise.all(writers.map(writer => writer.close()));
			expect((await first.readText("/shared")).trim().split("\n").sort()).toEqual(["peer-0", "peer-1", "seed"]);
			await first.refresh();
			await first.rename("/shared", "/moved");
			expect(await first.readText("/moved")).toContain("seed\n");
			await first.unlink("/moved");
			expect(await client.unsafe(`SELECT path FROM ${table}_entries`)).toHaveLength(0);
		} finally {
			await client.unsafe(`DROP TABLE IF EXISTS ${table}_entries`);
			await client.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await client.end();
		}
	});
});
