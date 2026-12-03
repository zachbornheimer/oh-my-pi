import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { resolveResumableSession } from "../../src/session/session-listing";
import { SessionWriteConflictError } from "../../src/session/session-storage";
import { SqlSessionStorage, type SqlSessionStorageClient } from "../../src/session/sql-session-storage";

const clients: SQL[] = [];
afterEach(async () => {
	await Promise.all(clients.splice(0).map(client => client.end()));
});

async function migratedFixture() {
	const real = new SQL("sqlite::memory:");
	clients.push(real);
	await real.unsafe(
		"CREATE TABLE omp_session_files (path TEXT PRIMARY KEY, content TEXT NOT NULL DEFAULT '', mtime_ms INTEGER NOT NULL, byte_len INTEGER NOT NULL DEFAULT 0, next_seq INTEGER NOT NULL DEFAULT 1, title TEXT, title_source TEXT, title_updated_at TEXT)",
	);
	await real.unsafe(
		"CREATE TABLE omp_session_files_entries (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY (path, seq))",
	);
	const file = "/sessions/project/2026-06-27T00-00-00-000Z_migrated-id.jsonl";
	const lines = [
		JSON.stringify({ type: "session", id: "migrated-id", timestamp: "2026-06-27T00:00:00.000Z", cwd: "/repo" }) +
			"\n",
		JSON.stringify({ type: "custom", payload: "x".repeat(65_536) }) + "\n",
		JSON.stringify({ type: "message", id: "last", message: { role: "user", content: "last turn" } }) + "\n",
	];
	const body = lines.join("");
	await real.unsafe(
		"INSERT INTO omp_session_files (path, content, mtime_ms, byte_len, next_seq) VALUES (?, '', 1, ?, ?)",
		[file, Buffer.byteLength(body), lines.length + 1],
	);
	for (let i = 0; i < lines.length; i++) {
		await real.unsafe("INSERT INTO omp_session_files_entries (path, seq, line, byte_len) VALUES (?, ?, ?, ?)", [
			file,
			i + 1,
			lines[i],
			Buffer.byteLength(lines[i]!),
		]);
	}
	const queries: { sql: string; values?: unknown[] }[] = [];
	let failEntries = false;
	const client: SqlSessionStorageClient = {
		options: { adapter: "sqlite" },
		async unsafe(sql, values) {
			queries.push({ sql, values });
			if (failEntries && sql.startsWith("INSERT INTO omp_session_files_entries"))
				throw new Error("entry publish failed");
			return real.unsafe(sql, values);
		},
		async transaction(callback) {
			return real.transaction(transaction =>
				callback({
					async unsafe(sql, values) {
						queries.push({ sql, values });
						if (failEntries && sql.startsWith("INSERT INTO omp_session_files_entries"))
							throw new Error("entry publish failed");
						return transaction.unsafe(sql, values);
					},
				}),
			);
		},
	};
	const storage = await SqlSessionStorage.create({ client });
	return {
		real,
		client,
		storage,
		file,
		body,
		queries,
		rejectEntries: () => {
			failEntries = true;
		},
	};
}

describe("migrated append-row sessions", () => {
	it("resolves an empty-body row and reads its transcript through bounded SQL windows", async () => {
		const { storage, file, body, queries } = await migratedFixture();
		expect(storage.statSync(file).size).toBe(Buffer.byteLength(body));
		queries.length = 0;
		expect((await resolveResumableSession("migrated-id", "/repo", "/sessions/project", storage))?.session.path).toBe(
			file,
		);
		expect(queries).toHaveLength(1);
		expect(await storage.readTextSlices(file, 100, 70)).toEqual([body.slice(0, 100), body.slice(-70)]);
		queries.length = 0;
		expect((await storage.readTextPrefixes([file], 100)).get(file)).toBe(body.slice(0, 100));
		expect(queries).toHaveLength(1);
		expect(await storage.readText(file)).toBe(body);
	});

	it("appends without losing migrated turns and persists metadata across restart", async () => {
		const { storage, client, real, file, body } = await migratedFixture();
		const writer = storage.openWriter(file);
		await writer.append("continued\n");
		await writer.close();
		const reopened = await SqlSessionStorage.create({ client });
		expect(await reopened.readText(file)).toBe(body + "continued\n");
		expect(reopened.statSync(file).size).toBe(Buffer.byteLength(body + "continued\n"));
		expect((await real.unsafe("SELECT content, next_seq FROM omp_session_files WHERE path = ?", [file]))[0]).toEqual({
			content: "",
			next_seq: 5,
		});
	});

	it("rolls back a rewrite when entry publication fails", async () => {
		const { storage, client, file, body, rejectEntries } = await migratedFixture();
		rejectEntries();
		await expect(
			storage.writeTextAtomic(file, "replacement\n", { expectedSize: Buffer.byteLength(body) }),
		).rejects.toThrow("entry publish failed");
		const reopened = await SqlSessionStorage.create({ client });
		expect(await reopened.readText(file)).toBe(body);
		expect(reopened.statSync(file).size).toBe(Buffer.byteLength(body));
	});

	it("rejects a stale conditional rewrite after a peer appended", async () => {
		const { storage, client, file, body } = await migratedFixture();
		const peer = await SqlSessionStorage.create({ client });
		const writer = peer.openWriter(file);
		await writer.append("peer turn\n");
		await writer.close();
		await expect(
			storage.writeTextAtomic(file, "replacement\n", { expectedSize: Buffer.byteLength(body) }),
		).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(await peer.readText(file)).toBe(body + "peer turn\n");
	});
	it("initializes an existing schema read-only and leaves legacy content untouched", async () => {
		const { real, client, file, body, queries } = await migratedFixture();
		await real.unsafe(
			"INSERT INTO omp_session_files (path, content, mtime_ms) VALUES ('/sessions/project/legacy.jsonl', 'legacy body', 1)",
		);
		queries.length = 0;
		const storage = await SqlSessionStorage.create({ client, createTable: false });
		expect(queries).toHaveLength(1);
		expect(queries[0]!.sql).toContain("byte_len + length(cast(content AS blob))");
		expect(storage.statSync("/sessions/project/legacy.jsonl").size).toBe(11);
		expect(await storage.readText(file)).toBe(body);
		expect(
			(await real.unsafe("SELECT content FROM omp_session_files WHERE path = '/sessions/project/legacy.jsonl'"))[0],
		).toEqual({ content: "legacy body" });
	});

	it("lazily migrates only the legacy path receiving an append", async () => {
		const { real, client } = await migratedFixture();
		await real.unsafe(
			"INSERT INTO omp_session_files (path, content, mtime_ms) VALUES ('/legacy/a', 'héllo\\n', 1), ('/legacy/b', 'untouched', 1)",
		);
		const storage = await SqlSessionStorage.create({ client });
		const writer = storage.openWriter("/legacy/a");
		await writer.append("next\n");
		await writer.close();
		expect(await storage.readText("/legacy/a")).toBe("héllo\\nnext\n");
		expect((await real.unsafe("SELECT content FROM omp_session_files WHERE path = '/legacy/b'"))[0]).toEqual({
			content: "untouched",
		});
	});

	it("rolls back metadata allocation when append entry insertion fails", async () => {
		const { storage, client, file, body, rejectEntries } = await migratedFixture();
		rejectEntries();
		const writer = storage.openWriter(file);
		await expect(writer.append("lost turn\n")).rejects.toThrow("entry publish failed");
		await storage.drain().catch(() => undefined);
		const reopened = await SqlSessionStorage.create({ client });
		expect(await reopened.readText(file)).toBe(body);
		expect(reopened.statSync(file).size).toBe(Buffer.byteLength(body));
	});

	it("keeps the target transcript when a create-only write encounters an existing row", async () => {
		const { storage, file, body } = await migratedFixture();
		await expect(storage.writeTextAtomic(file, "new session\n", { expectedSize: null })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
		expect(await storage.readText(file)).toBe(body);
	});
});
