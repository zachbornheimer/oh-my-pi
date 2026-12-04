/**
 * Integration: `SessionManager` driven by `SqlSessionStorage` (SQLite) instead of the file-backed store.
 * The second block holds the session's own full rewrite at the store while an entry is recorded, on SQLite
 * always and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";
import {
	BACKENDS,
	createHeldSessionFixture,
	isEntryAppend,
	isFullTranscriptWrite,
	virtualDir,
	WAITING_ENTRY,
} from "./sql-held-session-fixture";
import { HeldSqlClient } from "./sql-session-storage-held-client";
import { sqliteFixture } from "./sql-session-storage-fixture";

const { newClient } = sqliteFixture();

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

	it("rejects a stale rewrite after another SQL storage appends", async () => {
		const client = newClient();
		const sessionDir = virtualDir("/sessions/shared");
		const first = SessionManager.create("/cwd", sessionDir, await SqlSessionStorage.create({ client }));
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile() as string;

		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(await secondStorage.readText(sessionFile)).toContain("durable SQL peer turn");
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
});

// Each case below once reported "Session file changed before rewrite": the entry replaced the held rewrite with a
// synchronous full write stated against the size before it, which the storage index, already holding the rewrite's
// size, refused.
for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(
		`SessionManager + SqlSessionStorage: an entry recorded during its own rewrite (${adapter})`,
		() => {
			it("stores the entry with no conflict, and the entries after it", async () => {
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteAndRecordEntry();
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.flush();

				const { copies, holdsTheJournal, expectsWhatIsStored } = await s.readStoredTranscript([
					WAITING_ENTRY,
					"later turn",
				]);
				expect({ failures: s.failures, copies, holdsTheJournal, expectsWhatIsStored }).toEqual({
					failures: [],
					copies: [1, 1],
					holdsTheJournal: true,
					expectsWhatIsStored: true,
				});
			}, 120_000);

			it("appends the entry once after the landed rewrite, with no second full write", async () => {
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteAndRecordEntry();
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				await s.manager.flush();

				const afterLanding = s.client.statements.slice(landedAt);
				const { copies, holdsTheJournal } = await s.readStoredTranscript([WAITING_ENTRY]);
				expect({
					failures: s.failures,
					copies,
					holdsTheJournal,
					fullWritesAfterLanding: afterLanding.filter(isFullTranscriptWrite).length,
					appendsAfterLanding: afterLanding.filter(isEntryAppend).length,
				}).toEqual({
					failures: [],
					copies: [1],
					holdsTheJournal: true,
					fullWritesAfterLanding: 0,
					appendsAfterLanding: 1,
				});
			}, 120_000);

			// A read of the whole transcript can fail on one of a few hundred megabytes. The landed rewrite must not need
			// it: otherwise the session keeps the size from before the rewrite and every later full write is refused.
			it("records the landed rewrite without reading the transcript back, so a failing read cannot keep the old size", async () => {
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				let landed = false;
				const reads = s.failReadsOfTranscriptWhen(() => landed);
				const { rewrite } = await s.holdRewriteAndRecordEntry();
				landed = true;
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.rewriteEntries();
				await s.manager.flush();

				const { copies, expectsWhatIsStored } = await s.readStoredTranscript([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, readsAfterLanding: reads.count, copies, expectsWhatIsStored }).toEqual({
					failures: [],
					readsAfterLanding: 0,
					copies: [1, 1],
					expectsWhatIsStored: true,
				});
			}, 120_000);

			// A process that exits while its rewrite publishes seals the session and closes it: the entry that waited on the
			// rewrite the seal superseded goes out with close()'s write of the whole transcript.
			it("stores the entry when the session is sealed and closed during the rewrite", async () => {
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteAndRecordEntry();
				s.manager.seal();
				s.client.allowReplace.resolve();
				await rewrite;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.readStoredTranscript([WAITING_ENTRY]);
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
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const secondWriteStarted = Promise.withResolvers<void>();
				const sealed = Promise.withResolvers<void>();
				s.pauseSecondFullWrite(secondWriteStarted, sealed);
				const { rewrite } = await s.holdRewriteAndRecordEntry();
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

				const { copies, holdsTheJournal } = await s.readStoredTranscript([WAITING_ENTRY]);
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
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const failure = "the append of the waiting entries failed";
				const { rewrite } = await s.holdRewriteAndRecordEntry();
				s.failNextAppendWith(failure);
				s.client.allowReplace.resolve();
				await rewrite;

				const { copies, holdsTheJournal } = await s.readStoredTranscript([WAITING_ENTRY]);
				expect({ failures: s.failures, copies, holdsTheJournal }).toEqual({
					failures: [failure],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The same second full write holds the title's own entry. The title's append, queued behind the rewrite, must not
			// write that entry again: a duplicate ID in the stored transcript.
			it("stores a title set during the rewrite once when the rewrite writes the whole transcript again", async () => {
				await using s = await createHeldSessionFixture(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteAndRecordEntry();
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
				const { copies, holdsTheJournal } = await s.readStoredTranscript([
					WAITING_ENTRY,
					`"id":"${titleChange.id}"`,
				]);
				expect({
					failures: s.failures,
					fullWritesAfterLanding: s.client.statements.slice(landedAt).filter(isFullTranscriptWrite).length,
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
