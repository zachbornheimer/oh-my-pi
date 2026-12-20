import { describe, expect, it } from "bun:test";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { capturingClient } from "./sql-session-storage-fixture";
describe("SqlSessionStorage (dialect-specific SQL)", () => {
	it("PostgreSQL uses numbered placeholders and `||` concat", async () => {
		const { client, queries } = capturingClient("postgres");
		const storage = await SqlSessionStorage.create({ client });
		const writer = storage.openWriter("/s/p.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("octet_length(content)");
		expect(loadIndex?.sql).not.toMatch(/SELECT\s+path,\s*content\b/i);
		const scanAt = queries.findIndex(q => q.sql.startsWith("SELECT path") && q.sql.includes("octet_length(content)"));
		expect(queries[scanAt - 1]?.sql).toBe("SET LOCAL statement_timeout = '60s'");
		expect(queries.some(q => /^SET\s+statement_timeout\b/.test(q.sql))).toBe(false);

		const append = queries.find(q => q.sql.startsWith("WITH prev AS"));
		for (const placeholder of ["$1", "$2", "$3", "$4"]) expect(append?.sql).toContain(placeholder);
		expect(append?.sql).toContain("next_seq");
		expect(storage.adapter).toBe("postgres");
	});

	it("MySQL uses bound update values with `ON DUPLICATE KEY UPDATE` and `CONCAT()`", async () => {
		const { client, queries } = capturingClient("mysql");
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/replace.jsonl", "body\n");
		const writer = storage.openWriter("/s/m.jsonl");
		await writer.append("chunk\n");
		await writer.close();

		const loadIndex = queries.find(q => q.sql.startsWith("SELECT path"));
		expect(loadIndex?.sql).toContain("length(content)");
		expect(loadIndex?.sql).not.toMatch(/SELECT\s+path,\s*content\b/i);
		expect(queries.some(q => q.sql.includes("statement_timeout"))).toBe(false);

		const replace = queries.find(
			q => q.sql.includes("ON DUPLICATE KEY UPDATE") && q.sql.includes("title_updated_at"),
		);
		const updateValues = [expect.any(Number), 5, 2, null, null, null];
		expect(replace?.values).toEqual(["/s/replace.jsonl", ...updateValues, ...updateValues]);
		const append = queries.find(q => q.sql.includes("ON DUPLICATE KEY UPDATE byte_len"));
		expect(append?.sql).toContain("next_seq");
		expect(append?.sql).not.toContain("$1");
		expect(append?.values).toEqual(["/s/m.jsonl", expect.any(Number), 6, 6, 6, expect.any(Number)]);
		expect(storage.adapter).toBe("mysql");
	});

	it("rejects an unknown reported adapter unless `adapter` overrides it", async () => {
		await expect(SqlSessionStorage.create({ client: capturingClient("weirdb").client })).rejects.toThrow(
			/unable to infer adapter/,
		);
		const storage = await SqlSessionStorage.create({ client: capturingClient("").client, adapter: "postgres" });
		expect(storage.adapter).toBe("postgres");
	});
});
