/** Functional behavior against a real in-memory SQLite database. */

import { describe, expect, it } from "bun:test";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";
import { capturingClient, sqliteFixture } from "./sql-session-storage-fixture";

const SCHEMA = `CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', mtime_ms INTEGER NOT NULL, byte_len INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1, title TEXT, title_source TEXT, title_updated_at TEXT)`;
const NO_FULL_CONTENT_SELECT = /SELECT\s+content\s+AS\s+content/i;

const { newClient, createSqlite } = sqliteFixture();

async function selectRows(client: SQL, sql: string, values?: unknown[]): Promise<unknown[]> {
	return (await client.unsafe(sql, values)) as unknown[];
}

describe("SqlSessionStorage (SQLite backend)", () => {
	it("indexes writeText metadata and reads content asynchronously", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "line1\nline2\n");

		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(true);
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("line1\nline2\n");
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/a.jsonl", content: "" },
		]);
		expect(storage.statSync("/sessions/p/a.jsonl").size).toBe(12);
	});

	it("opens an initialized store without schema-write permission", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/read-only.jsonl", "saved transcript\n");
		const readOnly: SqlSessionStorageClient = {
			options: { adapter: "sqlite" },
			async transaction() {
				throw new Error("Transactions forbidden for the read-only fixture");
			},
			async unsafe(query, values) {
				if (!query.trimStart().startsWith("SELECT")) throw new Error("Schema writes forbidden");
				return client.unsafe(query, values);
			},
		};
		const resumed = await SqlSessionStorage.create({ client: readOnly });
		expect(await resumed.readText("/sessions/read-only.jsonl")).toBe("saved transcript\n");
	});
	it("createTable: false skips DDL and warms the metadata index without selecting full content", async () => {
		const client = newClient();
		await client.unsafe(SCHEMA);
		await client.unsafe(
			`CREATE TABLE omp_session_files_entries (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY (path, seq))`,
		);
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, ?)`, [
			"/sessions/p/huge.jsonl",
			"0123456789",
			Date.now(),
		]);
		const { client: wrapped, queries } = capturingClient("sqlite", client);

		const storage = await SqlSessionStorage.create({ client: wrapped, createTable: false });
		expect(storage.statSync("/sessions/p/huge.jsonl").size).toBe(10);
		expect(queries.some(q => q.sql.startsWith("CREATE TABLE"))).toBe(false);
		const warmup = queries.find(q => q.sql.startsWith("SELECT path"))?.sql;
		expect(warmup).toContain("length(cast(content AS blob))");
		expect(warmup).not.toMatch(/SELECT\s+path,\s*content\b/i);
		expect(queries.some(q => NO_FULL_CONTENT_SELECT.test(q.sql))).toBe(false);

		await storage.writeText("/s/x.jsonl", "ok");
		expect(await storage.readText("/s/x.jsonl")).toBe("ok");
	});

	const history = (client: SQL) =>
		selectRows(client, `SELECT path, line FROM omp_session_files_superseded ORDER BY seq`);

	it("keeps a peer's lines that a rewrite overwrites or drops", async () => {
		const { client, storage } = await createSqlite();
		const file = "/sessions/p/shared.jsonl";
		await storage.writeText(file, "head\n");
		const peer = await SqlSessionStorage.create({ client });
		const writer = peer.openWriter(file);
		await writer.append("peer one\n");
		await writer.append("peer two\n");
		await writer.close();

		await storage.writeText(file, "head\nmine\n");

		expect(await history(client)).toEqual([
			{ path: file, line: "peer one\n" },
			{ path: file, line: "peer two\n" },
		]);
	});

	it("moves history with a renamed session and purges it with a removed one", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/from.jsonl", "old\n");
		await storage.writeText("/sessions/p/from.jsonl", "new\n");

		await storage.rename("/sessions/p/from.jsonl", "/sessions/p/to.jsonl");
		expect(await history(client)).toEqual([{ path: "/sessions/p/to.jsonl", line: "old\n" }]);

		await storage.unlink("/sessions/p/to.jsonl");
		expect(await history(client)).toEqual([]);
	});

	it("adds history to a store an older build created", async () => {
		const client = newClient();
		await client.unsafe(SCHEMA);
		await client.unsafe(
			`CREATE TABLE omp_session_files_entries (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY (path, seq))`,
		);
		await SqlSessionStorage.create({ client });
		// Raw statements, as a build without history support issues them.
		await client.unsafe(`INSERT INTO omp_session_files (path, mtime_ms) VALUES ('/s/a.jsonl', 1)`);
		await client.unsafe(`INSERT INTO omp_session_files_entries VALUES ('/s/a.jsonl', 1, 'before', 6)`);
		await client.unsafe(`UPDATE omp_session_files_entries SET line = 'after' WHERE path = '/s/a.jsonl'`);

		expect(await history(client)).toEqual([{ path: "/s/a.jsonl", line: "before" }]);
	});
	it("listFilesSync returns only direct children matching the glob", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/dir/a.jsonl", "/dir/b.jsonl", "/dir/sub/c.jsonl", "/dir/note.bak"]) {
			await storage.writeText(path, "x");
		}
		expect(storage.listFilesSync("/dir", "*.jsonl").sort()).toEqual(["/dir/a.jsonl", "/dir/b.jsonl"]);
		expect(storage.listFilesSync("/dir", "*.bak")).toEqual(["/dir/note.bak"]);
	});

	it("writer appends reach SQL; flags='w' truncates the existing row", async () => {
		const { storage } = await createSqlite();
		const contentOf = async (path: string) => [{ content: await storage.readText(path) }];

		const writer = storage.openWriter("/sessions/p/session.jsonl");
		await writer.append('{"type":"session"}\n');
		await writer.append('{"type":"message"}\n');
		expect(await storage.readText("/sessions/p/session.jsonl")).toBe('{"type":"session"}\n{"type":"message"}\n');
		await storage.drain();
		expect(await contentOf("/sessions/p/session.jsonl")).toEqual([
			{ content: '{"type":"session"}\n{"type":"message"}\n' },
		]);
		await writer.close();

		await storage.writeText("/sessions/p/keep.jsonl", "old content\n");
		const truncating = storage.openWriter("/sessions/p/keep.jsonl", { flags: "w" });
		await truncating.append("fresh\n");
		await truncating.close();
		expect(await storage.readText("/sessions/p/keep.jsonl")).toBe("fresh\n");
		expect(await contentOf("/sessions/p/keep.jsonl")).toEqual([{ content: "fresh\n" }]);
	});

	it("statSync mtimes are strictly monotonic across rapid writes", async () => {
		const { storage } = await createSqlite();
		for (const path of ["/s/a", "/s/b", "/s/c"]) await storage.writeText(path, "1");
		const [a, b, c] = ["/s/a", "/s/b", "/s/c"].map(path => storage.statSync(path).mtimeMs);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	});

	it("drain() surfaces writer errors so background failures are observable", async () => {
		const { client, storage } = await createSqlite();
		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		await client.unsafe("DROP TABLE omp_session_files");
		const rejectedAppend = expect(writer.append("doomed\n")).rejects.toThrow();

		await expect(storage.drain()).rejects.toThrow();
		await rejectedAppend;
		expect(writer.getError()).toBeInstanceOf(Error);
	});

	it.each(["s1", "odd%_#name"])("deleteSessionWithArtifacts removes JSONL plus sidecar keys (%s)", async name => {
		const { client, storage } = await createSqlite();
		const doomed = [`/sessions/p/${name}.jsonl`, `/sessions/p/${name}/draft.txt`, `/sessions/p/${name}/sub/notes`];
		for (const path of [...doomed, "/sessions/p/other.jsonl"]) await storage.writeText(path, "x");

		await storage.deleteSessionWithArtifacts(doomed[0]);

		for (const path of doomed) expect(storage.existsSync(path)).toBe(false);
		expect(await selectRows(client, `SELECT path FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/other.jsonl" },
		]);
	});

	it("rename moves content and mtime over an existing destination; same-path keeps the row; missing → ENOENT", async () => {
		const { client, storage } = await createSqlite();
		await storage.writeText("/sessions/p/a.jsonl", "from-a\n");
		await storage.writeText("/sessions/p/b.jsonl", "from-b\n");
		const originalMtime = storage.statSync("/sessions/p/a.jsonl").mtimeMs;

		await storage.rename("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");
		expect(storage.existsSync("/sessions/p/a.jsonl")).toBe(false);
		expect(storage.statSync("/sessions/p/b.jsonl").mtimeMs).toBe(originalMtime);
		await storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl");
		expect(await storage.readText("/sessions/p/b.jsonl")).toBe("from-a\n");
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
			{ path: "/sessions/p/b.jsonl", content: "" },
		]);

		await client.unsafe(`DELETE FROM omp_session_files`);
		await expect(storage.rename("/sessions/p/b.jsonl", "/sessions/p/b.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.rename("/sessions/p/missing.jsonl", "/sessions/p/new.jsonl")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(storage.unlink("/sessions/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rename failures leave the destination intact (rolled back move, externally deleted source)", async () => {
		const { client, storage } = await createSqlite();
		const source = "/sessions/p/source.jsonl";
		const destination = "/sessions/p/destination.jsonl";
		await storage.writeText(source, "source\n");
		await storage.writeText(destination, "destination\n");
		await client.unsafe(
			`CREATE TRIGGER reject_session_move BEFORE UPDATE OF path ON omp_session_files ` +
				`WHEN OLD.path = '${source}' BEGIN SELECT RAISE(ABORT, 'move rejected'); END`,
		);

		await expect(storage.rename(source, destination)).rejects.toThrow("move rejected");
		expect(await storage.readText(source)).toBe("source\n");
		expect(await storage.readText(destination)).toBe("destination\n");

		await client.unsafe(`DELETE FROM omp_session_files WHERE path = ?`, [source]);
		await expect(storage.rename(source, destination)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await selectRows(client, `SELECT path, content FROM omp_session_files`)).toEqual([
			{ path: destination, content: "" },
		]);
	});

	it("refresh() reloads the mirror from SQL after out-of-band writes", async () => {
		const { client, storage } = await createSqlite();
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES (?, ?, ?)`, [
			"/peer/x.jsonl",
			"from peer\n",
			Date.now() + 5_000,
		]);
		expect(storage.existsSync("/peer/x.jsonl")).toBe(false);

		await storage.refresh();
		expect(await storage.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("readTextSlices returns head/tail byte windows via bounded SQL substrings", async () => {
		const { client, queries } = capturingClient("sqlite", newClient());
		const storage = await SqlSessionStorage.create({ client });
		const path = "/sessions/p/big.jsonl";
		await storage.writeText(path, "abcdefghij");

		queries.length = 0;
		expect(await storage.readTextSlices(path, 4, 3)).toEqual(["abcd", "hij"]);
		expect(queries).toHaveLength(1);
		expect(queries[0].sql).toContain("WITH RECURSIVE");
		expect(queries[0].sql).not.toMatch(NO_FULL_CONTENT_SELECT);

		expect((await storage.readTextSlices(path, 100, 0))[0]).toBe("abcdefghij");
		expect((await storage.readTextSlices(path, 0, 0))[0]).toBe("");
		expect((await storage.readTextSlices(path, 0, 100))[1]).toBe("abcdefghij");
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const { client, storage } = await createSqlite();
		const sessionPath = "/sessions/p/titled.jsonl";
		const header = `${JSON.stringify({ type: "session", id: "s", timestamp: "t1", cwd: "/repo" })}\n`;
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${header}`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const expected = { type: "title", title: "New", source: "user", updatedAt: "t2" };
		for (const target of [storage, await SqlSessionStorage.create({ client })]) {
			expect(JSON.parse((await target.readText(sessionPath)).split("\n")[0])).toMatchObject(expected);
			const [head] = await target.readTextSlices(sessionPath, 256, 0);
			expect(JSON.parse(head.split("\n")[0])).toMatchObject(expected);
		}
	});

	it("honors a custom table name and rejects unsafe identifiers", async () => {
		const client = newClient();
		const storage = await SqlSessionStorage.create({ client, table: "agent_sessions" });
		await storage.writeText("/sessions/p/x.jsonl", "hello\n");
		expect(await selectRows(client, `SELECT path, content FROM agent_sessions`)).toEqual([
			{ path: "/sessions/p/x.jsonl", content: "" },
		]);
		await expect(SqlSessionStorage.create({ client, table: "drop table users; --" })).rejects.toThrow(
			/table name must match/,
		);
	});
});
