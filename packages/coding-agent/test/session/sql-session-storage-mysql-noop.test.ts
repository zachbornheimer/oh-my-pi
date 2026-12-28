/**
 * MySQL reports `affectedRows: 0` for a matched-but-unchanged UPDATE, so a byte-identical `replaceIfSize`
 * must not surface as a `SessionWriteConflictError`. No live MySQL: the fake drives the REAL `mysql` adapter
 * branch with documented `affectedRows` semantics; driver flags (e.g. CLIENT_FOUND_ROWS) are unverified.
 */
import { describe, expect, it } from "bun:test";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const result = (affectedRows: number, rows: unknown[] = []): SqlSessionStorageResult =>
	Object.assign(rows, { affectedRows });

async function mysqlStorage() {
	const rows = new Map<string, string>();
	const entries = new Map<string, Map<number, string>>();
	const client: SqlSessionStorageClient = {
		options: { adapter: "mysql" },
		async unsafe(sql: string, values: unknown[] = []) {
			// Reads come from the entries, so the fake's line record stays empty.
			if (sql.includes("omp_session_files_log")) return result(0);
			if (sql.startsWith("WITH target AS")) {
				const content = rows.get(values[0] as string);
				return result(0, content === undefined ? [] : [{ content }]);
			}
			if (sql.endsWith("FOR UPDATE")) {
				const path = values[0] as string;
				return result(0, rows.has(path) ? [{ path }] : []);
			}
			if (sql.startsWith("DELETE FROM omp_session_files_entries")) {
				const [path, last] = values as [string, number | undefined];
				const lines = entries.get(path);
				for (const seq of lines?.keys() ?? []) if (last === undefined || seq > last) lines!.delete(seq);
				return result(0);
			}
			if (sql.startsWith("INSERT INTO omp_session_files_entries")) {
				for (let i = 0; i < values.length; i += 4) {
					const [path, seq, line] = values.slice(i, i + 3) as [string, number, string];
					let lines = entries.get(path);
					if (!lines) entries.set(path, (lines = new Map()));
					lines.set(seq, line);
					rows.set(
						path,
						[...lines]
							.sort(([a], [b]) => a - b)
							.map(([, text]) => text)
							.join(""),
					);
				}
				return result(1);
			}
			if (sql.startsWith("INSERT INTO omp_session_files")) {
				rows.set(values[0] as string, "");
				return result(1);
			}
			if (sql.startsWith("UPDATE")) {
				// Missing, mismatched and unchanged metadata all report zero affected rows.
				// The stateful entries branch still publishes the transcript.
				return result(0);
			}
			// The fake stands for a store whose history triggers are already installed.
			if (sql.startsWith("SELECT 1 AS present")) return result(0, [{ present: 1 }]);
			if (/^(CREATE|ALTER) TABLE|^SELECT (path|byte_len|f\.byte_len)/.test(sql)) return result(0);
			throw new Error(`mysqlFake: unhandled statement: ${sql.slice(0, 60)}`);
		},
		transaction: async callback => callback(client),
	};
	const storage = await SqlSessionStorage.create({ client });
	return { storage, rows };
}

const BODY = "title-slot-line\nheader-line\nentry-one\n";
const SIZE = Buffer.byteLength(BODY, "utf8");

describe("SqlSessionStorage (MySQL no-op replace)", () => {
	it("accepts a byte-identical replace on both the sync publish and atomic paths", async () => {
		const { storage, rows } = await mysqlStorage();
		expect(storage.adapter).toBe("mysql");
		await storage.writeText("/s/n.jsonl", BODY);

		// `writeTextSync` has no content readback: a backend conflict would land in the drain error latch.
		storage.writeTextSync("/s/n.jsonl", BODY, { expectedSize: SIZE });
		await storage.drain();
		// `writeTextAtomic` re-reads on backend failure and accepts the size match.
		await storage.writeTextAtomic("/s/n.jsonl", BODY, { expectedSize: SIZE });
		expect(rows.get("/s/n.jsonl")).toBe(BODY);
	});

	it.each([
		["another writer changed the body", `${BODY}peer-line\n`, SIZE],
		["the row is missing", undefined, 42],
	])("still throws a genuine conflict when %s", async (_, existing, expectedSize) => {
		const { storage } = await mysqlStorage();
		if (existing !== undefined) await storage.writeText("/s/c.jsonl", existing);

		await expect(storage.writeTextAtomic("/s/c.jsonl", BODY, { expectedSize })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
	});
});
