/**
 * Integration: `SessionManager` driven by `SqlSessionStorage` (SQLite) instead of the file-backed store.
 * The second block holds the session's own full rewrite at the store while an entry is recorded, on SQLite
 * always and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";
import { sessionFixtureSql } from "./sql-test-table";
import { HeldSqlClient } from "./sql-session-storage-held-client";
import { sqliteFixture } from "./sql-session-storage-fixture";

const { newClient } = sqliteFixture();

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows,
// so a resolved `open()` would address a different key than `create()` wrote.
const virtualDir = (dir: string): string => path.resolve(dir);

describe("SessionManager + SqlSessionStorage (SQLite)", () => {
	it("persists appended messages into SQL, reloads via open(), and lists sessions for the cwd", async () => {
		const client = newClient();
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/proj");
		const files: string[] = [];
		for (const text of ["alpha", "beta"]) {
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			manager.appendMessage(assistant(text));
			await manager.flush();
			await storage.drain();
			await manager.close();
			files.push(manager.getSessionFile() as string);
		}
		expect(files[0].startsWith(sessionDir)).toBe(true);

		const lines = (await storage.readText(files[0]!))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		// The fixed-width title slot is always the first physical line; the session header follows.
		expect(lines.map(line => line.type)).toEqual(["title", "session", "message"]);
		expect(lines[2].message).toMatchObject({ role: "assistant", content: [{ text: "alpha" }] });

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual(files.sort());
	});

	it("keeps another SQL storage's entries when a stale rewrite meets them", async () => {
		const client = newClient();
		const sessionDir = virtualDir("/sessions/shared");
		const first = SessionManager.create("/cwd", sessionDir, await SqlSessionStorage.create({ client }));
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile() as string;

		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		const failures: Error[] = [];
		first.onPersistenceError(error => failures.push(error));
		first.appendMessage({ role: "user", content: "primary session turn", timestamp: Date.now() });
		await first.rewriteEntries();
		await first.close();
		// Neither writer's turns are lost, and the primary keeps persisting without a latched conflict.
		expect(failures.filter(error => error instanceof SessionWriteConflictError)).toEqual([]);
		const stored = await secondStorage.readText(sessionFile);
		expect(stored).toContain("durable SQL peer turn");
		expect(stored).toContain("primary session turn");
		await client.end();
	});

	it.each(["append", "rewrite", "seal", "title"] as const)(
		"preserves entries recorded during the first queued SQL publish (%s)",
		async operation => {
			const client = new SQL("sqlite::memory:");
			const heldClient = new HeldSqlClient(client);
			const storage = await SqlSessionStorage.create({ client: heldClient });
			const sessionDir = virtualDir("/sessions/first-publish");
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			const failures: Error[] = [];
			manager.onPersistenceError(error => failures.push(error));
			heldClient.holdNextReplace = true;
			manager.appendMessage(assistant("first acknowledged reply"));
			await heldClient.replaceStarted.promise;
			const sessionFile = manager.getSessionFile() as string;
			expect(manager.isSessionConfirmedOnDisk()).toBe(false);
			expect(manager.captureState().expectedDiskSize).toBeNull();

			manager.appendMessage({ role: "user", content: "concurrent first turn", timestamp: Date.now() });
			manager.appendCustomEntry("session_exit", { reason: "normal" });
			const rewrite =
				operation === "rewrite"
					? manager.rewriteEntries()
					: operation === "title"
						? manager.setSessionName("first publish title", "user")
						: Promise.resolve();
			// A synchronous shutdown flush must not mistake our queued body for a peer's write.
			let flushFailure: unknown;
			try {
				manager.flushSync();
			} catch (error) {
				flushFailure = error;
			}
			const failuresBeforeConfirmation = failures.slice();
			if (operation === "seal") manager.seal();
			heldClient.allowReplace.resolve();
			expect(flushFailure).toBeUndefined();
			await rewrite;
			if (operation !== "seal") await manager.flush();
			await manager.close();

			expect(failuresBeforeConfirmation).toEqual([]);
			expect(failures).toEqual([]);
			const body = await storage.readText(sessionFile);
			expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
			const reopened = await SessionManager.open(sessionFile, sessionDir, storage);
			expect(reopened.getEntries()).toEqual(manager.getEntries());
			await reopened.close();
			await client.end();
		},
	);

	it("preserves the first transcript's queued tail when switching sessions", async () => {
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const sessionDir = virtualDir("/sessions/first-switch");
		const manager = SessionManager.create("/cwd", sessionDir, storage);
		heldClient.holdNextReplace = true;
		manager.appendMessage(assistant("reply before switching"));
		await heldClient.replaceStarted.promise;
		manager.appendMessage({ role: "user", content: "tail before switching", timestamp: Date.now() });
		const sessionFile = manager.getSessionFile() as string;
		const entries = manager.getEntries().slice();
		const switched = manager.newSession();
		heldClient.allowReplace.resolve();
		await switched;
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, sessionDir, storage);
		expect(reopened.getEntries()).toEqual(entries);
		await reopened.close();
		await client.end();
	});

	it("leaves a divergent SQL transcript untouched when the first publish loses to a peer", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const manager = SessionManager.create("/cwd", virtualDir("/sessions/first-peer"), storage);
		const sessionFile = manager.getSessionFile() as string;
		const peerStorage = await SqlSessionStorage.create({ client });
		const peerBody = "divergent peer transcript\n";
		await peerStorage.writeTextAtomic(sessionFile, peerBody, { expectedSize: null });

		manager.appendMessage(assistant("our unsaved reply"));
		manager.appendMessage({ role: "user", content: "our concurrent turn", timestamp: Date.now() });
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionWriteConflictError);
		await expect(manager.close()).rejects.toBeInstanceOf(Error);
		expect(await peerStorage.readText(sessionFile)).toBe(peerBody);
		await client.end();
	});

	it("counts a new session as resumable only once SQL confirms its first write", async () => {
		// The index entry appears before the backend acknowledges the write; an exit-time
		// resume hint read in that window would advertise a session the exit then loses.
		const client = newClient();
		const heldClient = new HeldSqlClient(client);
		const manager = SessionManager.create(
			"/cwd",
			virtualDir("/sessions/unconfirmed"),
			await SqlSessionStorage.create({ client: heldClient }),
		);
		heldClient.holdNextReplace = true;

		const firstWrite = manager.ensureOnDisk();
		await heldClient.replaceStarted.promise;
		expect(manager.isSessionOnDisk()).toBe(true);
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		heldClient.allowReplace.resolve();
		await firstWrite;
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);
		await manager.close();
	});

	it("does not confirm a new file whose atomic write a synchronous rewrite superseded", async () => {
		// SessionManager's synchronous rewrite fails the pending atomic write's commit guard
		// and queues its own publish; until that publish lands the store holds nothing.
		const client = newClient();
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const sessionFile = path.join(virtualDir("/sessions/superseded"), "s.jsonl");
		let atomicStillCurrent = true;

		const atomic = storage.writeTextAtomic(sessionFile, "atomic\n", { commitGuard: () => atomicStillCurrent });
		await Promise.resolve();
		// The atomic write's optimistic index entry is in place, its publish not yet started.
		expect(storage.existsSync(sessionFile)).toBe(true);
		atomicStillCurrent = false;
		heldClient.holdNextReplace = true;
		storage.writeTextSync(sessionFile, "sync\n");
		await atomic;
		await heldClient.replaceStarted.promise;
		expect(storage.existsConfirmedSync(sessionFile)).toBe(false);

		heldClient.allowReplace.resolve();
		await storage.drain();
		expect(storage.existsConfirmedSync(sessionFile)).toBe(true);
		expect(await storage.readText(sessionFile)).toBe("sync\n");
	});

	it("moves the session row to the new path on moveTo", async () => {
		// moveTo must go through the storage backend. A raw filesystem rename
		// finds no file under SQL storage, so the row stays at the old path and
		// the next resume reads the new path as missing or empty.
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const fromDir = virtualDir("/sessions/move-from");
		const toDir = virtualDir("/sessions/move-to");

		const manager = SessionManager.create("/cwd", fromDir, storage);
		manager.appendMessage(assistant("moved"));
		await manager.flush();
		await storage.drain();

		const oldFile = manager.getSessionFile();
		if (!oldFile) throw new Error("Expected session file");
		expect(oldFile.startsWith(fromDir)).toBe(true);
		expect((await storage.readText(oldFile)).length).toBeGreaterThan(0);

		await manager.moveTo("/other-cwd", toDir);
		await storage.drain();

		const newFile = manager.getSessionFile();
		if (!newFile) throw new Error("Expected session file after move");
		expect(newFile.startsWith(toDir)).toBe(true);
		const oldRows = await client.unsafe(`SELECT path FROM omp_session_files WHERE path = ?`, [oldFile]);
		expect(oldRows).toHaveLength(0);
		const after = await storage.readText(newFile);
		expect(after).toContain('"text":"moved"');
		// The fixed-width title slot is the first physical line; the session header follows.
		const header = JSON.parse(after.trim().split("\n")[1]);
		expect(header.cwd).toBe("/other-cwd");
		expect(header.previousSessionFiles).toEqual([oldFile]);

		await manager.close();
		await client.end();
	});
});

/** SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database. Each case uses a table of its own. */
const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
];

const WAITING_ENTRY = "entry recorded during the rewrite";

/** A session of two stored turns whose SQL statements go through a {@link HeldSqlClient}. */
async function openHeldSession(adapter: SqlSessionStorageAdapter, url: string) {
	const raw = new SQL(url);
	const table = `omp_rewrite_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const client = new HeldSqlClient(raw);
	client.holdQueryPrefix = "UPDATE ";
	const close = async (): Promise<void> => {
		client.allowReplace.resolve();
		if (adapter !== "sqlite") {
			await raw.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {entries}", table));
			await raw.unsafe(sessionFixtureSql("DROP TABLE IF EXISTS {table}", table));
		}
		await raw.end();
	};
	try {
		const storage = await SqlSessionStorage.create({ client, adapter, table });
		const manager = SessionManager.create("/cwd", virtualDir(`/sessions/${table}`), storage);
		const failures: string[] = [];
		manager.onPersistenceError(error => failures.push(error.message));
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile() as string;
		manager.appendMessage(assistant("seed reply"));
		manager.appendMessage({ role: "user", content: "before rewrite", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		return {
			client,
			storage,
			manager,
			sessionFile,
			failures,
			/** A full write of the table's rows, stated against a size or not; an append never runs it. */
			fullWrite: /^(UPDATE \w+ SET content|INSERT INTO \w+ \(path, content, mtime_ms, byte_len, next_seq, title)/,
			append: /^INSERT INTO \w+ \(path, content, mtime_ms\) VALUES/,
			/**
			 * Edit an entry in place and start `rewriteEntries()` (as `#markPendingRetryErrors` does); once its full write
			 * is held at the store, record {@link WAITING_ENTRY}. Returns the rewrite without hiding failures.
			 */
			async holdRewriteWithWaitingEntry(): Promise<{ rewrite: Promise<unknown> }> {
				const turn = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
				if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected user turn");
				turn.message.content = "annotated before rewrite";
				client.holdNextReplace = true;
				const rewrite = manager.rewriteEntries();
				await client.replaceStarted.promise;
				manager.appendMessage({ role: "user", content: WAITING_ENTRY, timestamp: Date.now() });
				return { rewrite };
			},
			appendUser(content: string) {
				manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			},
			closeResult(): Promise<string> {
				return manager.close().then(
					() => "closed",
					(err: unknown) => String(err),
				);
			},
			/** Counts of each text in the stored row (read past the storage index) and whether it matches the journal. */
			async check(texts: string[]) {
				const rows = (await raw.unsafe(
					sessionFixtureSql(
						adapter === "postgres"
							? "SELECT line FROM {entries} WHERE path = $1 ORDER BY seq"
							: "SELECT line FROM {entries} WHERE path = ? ORDER BY seq",
						table,
					),
					[sessionFile],
				)) as Array<{ line: string }>;
				const body = rows.map(row => row.line).join("");
				const ids = body
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => JSON.parse(line) as { type?: unknown; id?: unknown })
					.filter(record => record.type !== "title" && record.type !== "session")
					.map(record => record.id);
				return {
					copies: texts.map(text => body.split(text).length - 1),
					holdsTheJournal: JSON.stringify(ids) === JSON.stringify(manager.getEntries().map(entry => entry.id)),
					expectsWhatIsStored: manager.captureState().expectedDiskSize === Buffer.byteLength(body, "utf8"),
				};
			},
			async [Symbol.asyncDispose]() {
				client.allowReplace.resolve();
				try {
					await manager.close();
				} finally {
					await close();
				}
			},
		};
	} catch (err) {
		await close();
		throw err;
	}
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(
		`SessionManager + SqlSessionStorage: an entry recorded during its own rewrite (${adapter})`,
		() => {
			// Before the fix each case reported "Session file changed before rewrite": the entry replaced the held rewrite
			// with a synchronous full write stated against the size before it, which the storage index, already holding the
			// rewrite's size, refused.
			it("stores the entry with no conflict, and the entries after it", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.flush();

				const { copies, holdsTheJournal, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, copies, holdsTheJournal, expectsWhatIsStored }).toEqual({
					failures: [],
					copies: [1, 1],
					holdsTheJournal: true,
					expectsWhatIsStored: true,
				});
			}, 120_000);

			it("appends the entry once after the landed rewrite, with no second full write", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				await s.manager.flush();

				const afterLanding = s.client.statements.slice(landedAt);
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({
					failures: s.failures,
					copies,
					holdsTheJournal,
					fullWritesAfterLanding: afterLanding.filter(query => s.fullWrite.test(query)).length,
					appendsAfterLanding: afterLanding.filter(query => s.append.test(query)).length,
				}).toEqual({
					failures: [],
					copies: [1],
					holdsTheJournal: true,
					fullWritesAfterLanding: 0,
					appendsAfterLanding: 1,
				});
			}, 120_000);

			// Before the fix the entry also moved the disk epoch, so the landed rewrite was recorded only once a read of the
			// whole transcript matched it. That read can fail on a transcript of a few hundred megabytes; the session then
			// kept the size from before the rewrite, and every later full write stated it and was refused. Now the epoch does
			// not move and nothing reads the transcript back: a change that reads it again meets the failure injected here.
			it("records the landed rewrite without reading the transcript back, so a failing read cannot keep the old size", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				let landed = false;
				let readsAfterLanding = 0;
				const readText = s.storage.readText.bind(s.storage);
				s.storage.readText = async requested => {
					if (landed && requested === s.sessionFile) {
						readsAfterLanding++;
						throw new Error("canceling statement due to statement timeout");
					}
					return readText(requested);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				landed = true;
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.rewriteEntries();
				await s.manager.flush();

				const { copies, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, readsAfterLanding, copies, expectsWhatIsStored }).toEqual({
					failures: [],
					readsAfterLanding: 0,
					copies: [1, 1],
					expectsWhatIsStored: true,
				});
			}, 120_000);

			// A process that exits while its rewrite publishes seals the session and closes it: the entry that waited on the
			// rewrite the seal superseded goes out with close()'s write of the whole transcript.
			it("stores the entry when the session is sealed and closed during the rewrite", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.manager.seal();
				s.client.allowReplace.resolve();
				await rewrite;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// A title set during the rewrite changes the body's title slot and header, so the landed rewrite publishes the
			// whole transcript again instead of appending the waiting entry. When the seal supersedes that second write before
			// it reaches the store, only the first body, which lacks the entry, has landed: close() must still write it.
			it("stores the entry when the session is sealed before the rewrite's second full write lands", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const secondWriteStarted = Promise.withResolvers<void>();
				const sealed = Promise.withResolvers<void>();
				let fullWrites = 0;
				const writeTextAtomic = s.storage.writeTextAtomic.bind(s.storage);
				s.storage.writeTextAtomic = async (requested, content, options) => {
					if (requested === s.sessionFile && ++fullWrites === 2) {
						secondWriteStarted.resolve();
						await sealed.promise;
					}
					return writeTextAtomic(requested, content, options);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				// Handled here: a rejection left unhandled until the awaits below would fail whichever test runs then.
				const renamed = s.manager.setSessionName("renamed during the rewrite", "user").then(
					value => ({ value }),
					error => ({ error }),
				);
				s.client.allowReplace.resolve();
				const sealedAtSecondWrite = await Promise.race([
					secondWriteStarted.promise.then(() => true),
					rewrite.then(() => false),
				]);
				s.manager.seal();
				sealed.resolve();
				await rewrite;
				expect(await renamed).toEqual({ value: true });
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, sealedAtSecondWrite, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					sealedAtSecondWrite: true,
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The append that carries the waiting entries can fail before it reaches the store, as preparing an entry does
			// for a blob it cannot write. The failure is reported, and the rewrite publishes the whole transcript again
			// instead of leaving the entries out of a file it marks current.
			it("saves the entry with the rewrite's next full write when its append fails", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const failure = "the append of the waiting entries failed";
				let failNextAppend = false;
				const openWriter = s.storage.openWriter.bind(s.storage);
				s.storage.openWriter = (writerPath, options) => {
					const writer = openWriter(writerPath, options);
					const appendSync = writer.appendSync?.bind(writer);
					if (appendSync) {
						writer.appendSync = line => {
							if (!failNextAppend) return appendSync(line);
							failNextAppend = false;
							throw new Error(failure);
						};
					}
					return writer;
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				failNextAppend = true;
				s.client.allowReplace.resolve();
				await rewrite;

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ failures: s.failures, copies, holdsTheJournal }).toEqual({
					failures: [failure],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The same second full write holds the title's own entry. The title's append, queued behind the rewrite, must not
			// write that entry again: a duplicate ID in the stored transcript.
			it("stores a title set during the rewrite once when the rewrite writes the whole transcript again", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const renamed = s.manager.setSessionName("renamed during the rewrite", "user").then(
					value => ({ value }),
					error => ({ error }),
				);
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				expect(await renamed).toEqual({ value: true });
				await s.manager.flush();

				const titleChange = s.manager.getEntries().find(entry => entry.type === "title_change");
				if (!titleChange) throw new Error("Expected the title's entry in the journal");
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY, `"id":"${titleChange.id}"`]);
				expect({
					failures: s.failures,
					fullWritesAfterLanding: s.client.statements.slice(landedAt).filter(query => s.fullWrite.test(query))
						.length,
					copies,
					holdsTheJournal,
				}).toEqual({
					failures: [],
					fullWritesAfterLanding: 1,
					copies: [1, 1],
					holdsTheJournal: true,
				});
			}, 120_000);
		},
	);
}
