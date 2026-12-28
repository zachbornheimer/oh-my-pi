/**
 * Two omp processes on one session id, stored in SQL: neither loses a turn or ends up unable to save.
 * SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

const postgresUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
const sessionDir = path.resolve("/sessions/two-writers");
const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const line = (id: string) => `${JSON.stringify({ type: "message", id })}\n`;

describe.each([
	["sqlite", "sqlite::memory:"],
	["postgres", postgresUrl],
] as const)("two writers on one session (%s)", (adapter, url) => {
	const clients: SQL[] = [];
	afterEach(async () => {
		await Promise.all(clients.splice(0).map(client => client.end()));
	});

	/** A client and table of this case's own; `storage()` is one process's view of them. */
	function store() {
		const client = new SQL(url!);
		clients.push(client);
		const table = `two_writers_${Bun.randomUUIDv7("hex").slice(-12)}`;
		return { client, table, storage: () => SqlSessionStorage.create({ client, table }) };
	}

	async function expectEachOnce(storage: SqlSessionStorage, file: string, turns: readonly string[]) {
		const body = await storage.readText(file);
		for (const turn of turns) expect({ turn, count: body.split(turn).length - 1 }).toEqual({ turn, count: 1 });
	}

	it.skipIf(!url)("keeps every turn when both stay open and rewrite, then resumes", async () => {
		const db = store();
		const first = SessionManager.create("/cwd", sessionDir, await db.storage());
		await first.ensureOnDisk();
		const file = first.getSessionFile() as string;
		const second = await SessionManager.open(file, sessionDir, await db.storage());

		first.appendMessage(user("turn first-a"));
		second.appendMessage(user("turn second-a"));
		await first.flush();
		await second.flush();
		await first.rewriteEntries();
		await second.rewriteEntries();
		first.appendMessage(user("turn first-b"));
		second.appendMessage(user("turn second-b"));
		if (adapter === "postgres") await Promise.all([first.rewriteEntries(), second.rewriteEntries()]);
		else await first.rewriteEntries();
		await second.close();
		await first.close();
		const turns = ["turn first-a", "turn second-a", "turn first-b", "turn second-b"];
		await expectEachOnce(await db.storage(), file, turns);

		const resumed = await SessionManager.open(file, sessionDir, await db.storage());
		resumed.appendMessage(user("turn after"));
		await resumed.rewriteEntries();
		await resumed.close();
		await expectEachOnce(await db.storage(), file, [...turns, "turn after"]);
	});

	it.skipIf(!url)("resumes the primary after a session opened by mistake", async () => {
		const db = store();
		const first = SessionManager.create("/cwd", sessionDir, await db.storage());
		await first.ensureOnDisk();
		const file = first.getSessionFile() as string;
		first.appendMessage(user("turn primary-one"));
		await first.close();

		const mistake = await SessionManager.open(file, sessionDir, await db.storage());
		mistake.appendMessage(user("turn mistaken"));
		await mistake.close();

		const resumed = await SessionManager.open(file, sessionDir, await db.storage());
		resumed.appendMessage(user("turn primary-two"));
		await resumed.rewriteEntries();
		await resumed.close();
		await expectEachOnce(await db.storage(), file, ["turn primary-one", "turn mistaken", "turn primary-two"]);
	});
	it.skipIf(!url)("drops its own removed line, keeps history of it, and keeps an unread peer line", async () => {
		const db = store();
		const file = path.join(sessionDir, "peer.jsonl");
		const first = await db.storage();
		await first.writeText(file, line("a") + line("gone"));
		const second = await db.storage();
		const writer = second.openWriter(file);
		await writer.append(line("peer"));
		await writer.close();

		await first.writeTextAtomic(file, line("a") + line("c"), { expectedSize: first.statSync(file).size });

		expect(await (await db.storage()).readText(file)).toBe(line("a") + line("peer") + line("c"));
		const history = (await db.client.unsafe(`SELECT line FROM ${db.table}_superseded`)) as { line: string }[];
		expect(history.map(row => row.line)).toContain(line("gone"));
	});
});
