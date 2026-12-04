/** Fixture for the rewrite-versus-entry race: a session whose SQL statements pass through a {@link HeldSqlClient}. */

import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SqlSessionStorageAdapter, SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";
import { HeldSqlClient } from "./sql-session-storage-held-client";
import { sessionFixtureSql } from "./sql-test-table";

export const WAITING_ENTRY = "entry recorded during the rewrite";

/** Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows. */
export const virtualDir = (dir: string): string => path.resolve(dir);

/** SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database. Each case uses a table of its own. */
export const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
];

/** A full write of the table's rows, stated against a size or not; an append never runs it. */
const FULL_TRANSCRIPT_WRITE =
	/^(UPDATE \w+ SET content|INSERT INTO \w+ \(path, content, mtime_ms, byte_len, next_seq, title)/;
const ENTRY_APPEND = /^INSERT INTO \w+ \(path, content, mtime_ms\) VALUES/;

export const isFullTranscriptWrite = (statement: string): boolean => FULL_TRANSCRIPT_WRITE.test(statement);
export const isEntryAppend = (statement: string): boolean => ENTRY_APPEND.test(statement);

/** The ids of the journal records in a stored transcript body, in order; the title slot and header carry none. */
function journalIdsOf(body: string): unknown[] {
	const records = body
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line) as { type?: unknown; id?: unknown });
	return records.filter(record => record.type !== "title" && record.type !== "session").map(record => record.id);
}

export async function createHeldSessionFixture(adapter: SqlSessionStorageAdapter, url: string) {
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
			/**
			 * Edit an entry in place and start `rewriteEntries()` (as `#markPendingRetryErrors` does); once its full write
			 * is held at the store, record {@link WAITING_ENTRY}. Returns the rewrite without hiding failures.
			 */
			async holdRewriteAndRecordEntry(): Promise<{ rewrite: Promise<unknown> }> {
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
			/** Fault: every read of the session's transcript after `armed()` turns true throws; returns the read counter. */
			failReadsOfTranscriptWhen(armed: () => boolean): { readonly count: number } {
				const readText = storage.readText.bind(storage);
				const reads = { count: 0 };
				storage.readText = async requested => {
					if (armed() && requested === sessionFile) {
						reads.count++;
						throw new Error("canceling statement due to statement timeout");
					}
					return readText(requested);
				};
				return reads;
			},
			/** Fault: the next append of the waiting entries throws `failure` before it reaches the store. */
			failNextAppendWith(failure: string): void {
				let armed = true;
				const openWriter = storage.openWriter.bind(storage);
				storage.openWriter = (writerPath, options) => {
					const writer = openWriter(writerPath, options);
					const appendSync = writer.appendSync?.bind(writer);
					if (appendSync) {
						writer.appendSync = line => {
							if (!armed) return appendSync(line);
							armed = false;
							throw new Error(failure);
						};
					}
					return writer;
				};
			},
			/** Fault: the session's second full atomic write waits for `release` after resolving `started`. */
			pauseSecondFullWrite(started: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>): void {
				let fullWrites = 0;
				const writeTextAtomic = storage.writeTextAtomic.bind(storage);
				storage.writeTextAtomic = async (requested, content, options) => {
					if (requested === sessionFile && ++fullWrites === 2) {
						started.resolve();
						await release.promise;
					}
					return writeTextAtomic(requested, content, options);
				};
			},
			/** Counts of each text in the stored row (read past the storage index) and whether it matches the journal. */
			async readStoredTranscript(texts: string[]) {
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
				return {
					copies: texts.map(text => body.split(text).length - 1),
					holdsTheJournal:
						JSON.stringify(journalIdsOf(body)) === JSON.stringify(manager.getEntries().map(entry => entry.id)),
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
