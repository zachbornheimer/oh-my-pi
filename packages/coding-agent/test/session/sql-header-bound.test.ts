import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { SqlSessionStorage, type SqlSessionStorageClient } from "../../src/session/sql-session-storage";
import { readSessionHeaderId } from "../../src/session/session-loader";
import { serializeTitleSlot } from "../../src/session/session-title-slot";
const bound = 1024 * 1024;
const clients: SQL[] = [];
afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.end()));
});
async function fixture() {
	const real = new SQL("sqlite::memory:");
	clients.push(real);
	const queries: { sql: string; values?: unknown[] }[] = [];
	const client: SqlSessionStorageClient = {
		options: { adapter: "sqlite" },
		async unsafe(sql, values) {
			queries.push({ sql, values });
			return real.unsafe(sql, values);
		},
		async transaction(callback) {
			return real.transaction(transaction => callback(transaction));
		},
	};
	return { storage: await SqlSessionStorage.create({ client }), queries };
}
describe("bounded SQL session header lookup", () => {
	it("reads exactly one bounded substring query for many entries", async () => {
		const { storage, queries } = await fixture();
		const file = "/sessions/large.jsonl";
		await storage.writeText(
			file,
			JSON.stringify({ type: "session", id: "large" }) + "\n" + '{"type":"message"}\n'.repeat(100_000),
		);
		queries.length = 0;
		expect(await readSessionHeaderId(file, storage)).toBe("large");
		expect(queries).toHaveLength(1);
		expect(queries[0]!.sql).toMatch(/substr/i);
		expect(queries[0]!.values).toContain(bound);
		expect(queries[0]!.sql).not.toMatch(/SELECT\s+content\s+AS\s+content/i);
	});
	it("parses a header whose newline ends exactly at the bound", async () => {
		const { storage } = await fixture();
		const base = JSON.stringify({ type: "session", id: "boundary", padding: "" });
		const header = JSON.stringify({ type: "session", id: "boundary", padding: "x".repeat(bound - 1 - base.length) });
		expect(header.length + 1).toBe(bound);
		await storage.writeText("/sessions/boundary.jsonl", header + "\n{}");
		expect(await readSessionHeaderId("/sessions/boundary.jsonl", storage)).toBe("boundary");
	});
	it("refuses an oversized header with path and bound", async () => {
		const { storage } = await fixture();
		const file = "/sessions/oversize.jsonl";
		await storage.writeText(file, JSON.stringify({ type: "session", id: "huge", padding: "x".repeat(bound) }) + "\n");
		await expect(readSessionHeaderId(file, storage)).rejects.toThrow(
			`${file}" exceeds the ${bound}-byte prefix bound`,
		);
	});
	it("skips the title slot and never parses the truncated transcript tail", async () => {
		const { storage } = await fixture();
		const file = "/sessions/named.jsonl";
		await storage.writeText(
			file,
			serializeTitleSlot({ title: "", updatedAt: new Date().toISOString() }) +
				JSON.stringify({ type: "session", id: "named-id" }) +
				"\n{invalid tail",
		);
		await storage.updateSessionTitle(file, { title: "A title", source: "user", updatedAt: new Date().toISOString() });
		expect(await readSessionHeaderId(file, storage)).toBe("named-id");
	});
});
