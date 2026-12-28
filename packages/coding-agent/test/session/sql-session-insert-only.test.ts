/**
 * The SQL store records every line in `<table>_log`, where rows are inserted and never changed. Two
 * processes on one session id both keep their turns, and `<table>_entries` is a read copy of the record.
 * SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

const postgresUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
const sessionDir = path.resolve("/sessions/insert-only");
const file = path.join(sessionDir, "plain.jsonl");
const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const line = (id: string, text = id) => `${JSON.stringify({ type: "message", id, text })}\n`;

describe.each([
	["sqlite", "sqlite::memory:"],
	["postgres", postgresUrl],
] as const)("insert-only SQL session record (%s)", (adapter, url) => {
	const clients: SQL[] = [];
	afterEach(async () => {
		await Promise.all(clients.splice(0).map(client => client.end()));
	});

	/** A client and table of this case's own; `storage()` is one process's view of them. */
	function store() {
		const client = new SQL(url!);
		clients.push(client);
		const table = `insert_only_${Bun.randomUUIDv7("hex").slice(-12)}`;
		const rows = async <Row>(query: string, values: unknown[] = []): Promise<Row[]> => [
			...((await client.unsafe(query, values)) as Row[]),
		];
		return {
			storage: () => SqlSessionStorage.create({ client, table }),
			rows,
			table,
			log: () =>
				rows<{ path: string; line: string; removed: number }>(
					`SELECT path, line, removed FROM ${table}_log ORDER BY id`,
				),
			/** A session as a build without the log stored it. */
			async storeWithoutLog(target: string, content: string) {
				const values = adapter === "postgres" ? "$1, $2" : "?, ?";
				await rows(`INSERT INTO ${table} (path, content, mtime_ms) VALUES (${values}, 1)`, [target, content]);
			},
		};
	}

	async function expectEachOnce(storage: SqlSessionStorage, target: string, turns: readonly string[]) {
		const body = await storage.readText(target);
		for (const turn of turns) expect({ turn, count: body.split(turn).length - 1 }).toEqual({ turn, count: 1 });
	}

	it.skipIf(!url)("keeps both processes' turns through appends, a full rewrite and a resume", async () => {
		const db = store();
		const first = SessionManager.create("/cwd", sessionDir, await db.storage());
		await first.ensureOnDisk();
		const session = first.getSessionFile() as string;
		const second = await SessionManager.open(session, sessionDir, await db.storage());

		first.appendMessage(user("turn first"));
		second.appendMessage(user("turn second"));
		await first.flush();
		await second.flush();
		await expectEachOnce(await db.storage(), session, ["turn first", "turn second"]);

		await first.rewriteEntries();
		await expectEachOnce(await db.storage(), session, ["turn first", "turn second"]);
		await second.close();
		await first.close();

		const resumed = await SessionManager.open(session, sessionDir, await db.storage());
		resumed.appendMessage(user("turn resumed"));
		await resumed.rewriteEntries();
		await resumed.close();
		await expectEachOnce(await db.storage(), session, ["turn first", "turn second", "turn resumed"]);
		const logged = (await db.log()).map(row => row.line).join("");
		for (const turn of ["turn first", "turn second", "turn resumed"]) expect(logged).toContain(turn);
	});

	it.skipIf(!url)("only adds rows when a writer changes and removes its own lines", async () => {
		const db = store();
		const storage = await db.storage();
		await storage.writeText(file, line("a") + line("b", "before") + line("gone"));
		const before = await db.log();

		await storage.writeTextAtomic(file, line("a") + line("b", "after"), {
			expectedSize: storage.statSync(file).size,
		});

		const after = await db.log();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after.slice(before.length).map(row => [row.line, row.removed])).toEqual([
			[line("b", "after"), 0],
			[line("gone"), 1],
		]);
		expect(await (await db.storage()).readText(file)).toBe(line("a") + line("b", "after"));
	});

	it.skipIf(!url)("restores a line another process dropped from the read copy", async () => {
		const db = store();
		const mine = await db.storage();
		await mine.writeText(file, line("a"));
		const peer = (await db.storage()).openWriter(file);
		await peer.append(line("peer"));
		await peer.close();
		// What a build without the log does when it rewrites from a body that never held the peer's line.
		await db.rows(`DELETE FROM ${db.table}_entries WHERE seq > 1`);

		await mine.writeTextAtomic(file, line("a") + line("c"), { expectedSize: mine.statSync(file).size });

		const body = await (await db.storage()).readText(file);
		for (const id of ["a", "peer", "c"]) expect(body.split(line(id)).length - 1).toBe(1);
	});

	it.skipIf(!url)("copies a session stored before the log into it ahead of the first change", async () => {
		const db = store();
		await db.storage();
		const other = path.join(sessionDir, "appended.jsonl");
		const old = line("a") + line("b");
		await db.storeWithoutLog(file, old);
		await db.storeWithoutLog(other, old);
		const storage = await db.storage();

		expect(await storage.readText(file)).toBe(old);
		await storage.writeTextAtomic(file, line("a"), { expectedSize: storage.statSync(file).size });
		const writer = storage.openWriter(other);
		await writer.append(line("c"));
		await writer.close();

		const logged = await db.log();
		const of = (target: string) => logged.filter(row => row.path === target).map(row => [row.line, row.removed]);
		expect(of(file)).toEqual([
			[line("a"), 0],
			[line("b"), 0],
			[line("b"), 1],
		]);
		expect(of(other)).toEqual([
			[line("a"), 0],
			[line("b"), 0],
			[line("c"), 0],
		]);
		expect(await (await db.storage()).readText(file)).toBe(line("a"));
		expect(await (await db.storage()).readText(other)).toBe(old + line("c"));
	});

	it.skipIf(!url)("moves and purges the log when a build without it renames or removes a session", async () => {
		const db = store();
		await (await db.storage()).writeText(file, line("a"));
		const moved = path.join(sessionDir, "moved.jsonl");

		await db.rows(`UPDATE ${db.table} SET path = '${moved}'`);
		expect((await db.log()).map(row => row.path)).toEqual([moved]);

		await db.rows(`DELETE FROM ${db.table}`);
		expect(await db.log()).toEqual([]);
	});
});
