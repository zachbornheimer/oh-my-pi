/** Superseded-line history, against a real in-memory SQLite database. */

import { describe, expect, it } from "bun:test";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SQL } from "bun";
import { sqliteFixture } from "./sql-session-storage-fixture";

const { newClient, createSqlite } = sqliteFixture();

const history = async (client: SQL) =>
	(await client.unsafe(`SELECT path, line FROM omp_session_files_superseded ORDER BY seq`)) as unknown[];

describe("SqlSessionStorage superseded-line history", () => {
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

	it("copies only the removed line when the later lines shift up", async () => {
		const { client, storage } = await createSqlite();
		const lines = Array.from({ length: 450 }, (_, index) => `line ${index}\n`);
		await storage.writeText("/sessions/p/shift.jsonl", lines.join(""));

		await storage.writeText("/sessions/p/shift.jsonl", lines.toSpliced(1, 1).join(""));

		const kept = (await history(client)) as { line: string }[];
		// The tail delete runs before the shifted lines are rewritten, so the last line is copied too.
		expect(kept.map(row => row.line)).toEqual(["line 1\n", "line 449\n"]);
	});

	it("stores a line once however often writers overwrite each other", async () => {
		const { client, storage } = await createSqlite();
		const file = "/sessions/p/pingpong.jsonl";
		for (let turn = 0; turn < 3; turn++) {
			await storage.writeText(file, "mine\n");
			await storage.writeText(file, "theirs\n");
		}

		expect(await history(client)).toHaveLength(2);
	});

	it("keeps legacy header content that is replaced, not content that only grows", async () => {
		const { client } = await createSqlite();
		await client.unsafe(`INSERT INTO omp_session_files (path, content, mtime_ms) VALUES ('/s/l.jsonl', 'a\n', 1)`);
		await client.unsafe(`UPDATE omp_session_files SET content = 'a\nb\n'`);
		expect(await history(client)).toEqual([]);

		await client.unsafe(`UPDATE omp_session_files SET content = ''`);
		expect(await history(client)).toEqual([{ path: "/s/l.jsonl", line: "a\nb\n" }]);
	});

	it("still opens a store where history cannot be installed", async () => {
		const client = newClient();
		await client.unsafe(
			`CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', mtime_ms INTEGER NOT NULL, byte_len INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1, title TEXT, title_source TEXT, title_updated_at TEXT)`,
		);
		await client.unsafe(
			`CREATE TABLE omp_session_files_entries (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY (path, seq))`,
		);
		const busy: SqlSessionStorageClient = {
			options: { adapter: "sqlite" },
			unsafe: (query, values) => client.unsafe(query, values),
			async transaction() {
				throw new Error("database is locked");
			},
		};

		const storage = await SqlSessionStorage.create({ client: busy });

		expect(storage.listFilesSync("/s", "*.jsonl")).toEqual([]);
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
		await client.unsafe(
			`CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', mtime_ms INTEGER NOT NULL, byte_len INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1, title TEXT, title_source TEXT, title_updated_at TEXT)`,
		);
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
});
