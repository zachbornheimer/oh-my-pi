import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import {
	listSessions,
	listSessionsForPicker,
	resolveResumableSession,
	resolveResumeTarget,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	resolveSessionStorage,
	setSessionStorageForTesting,
} from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { SQL } from "bun";

const SESSION_DIR = "/sessions/project";

function writeSession(storage: MemorySessionStorage, file: string, firstPrompt: string): void {
	const header = { type: "session", id: "cache-id", cwd: "/repo", title: "T", timestamp: "2026-06-27T00:00:00.000Z" };
	const message = { type: "message", message: { role: "user", content: firstPrompt } };
	storage.writeTextSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
}

function setup(firstPrompt: string | null) {
	const storage = new MemorySessionStorage();
	const file = `${SESSION_DIR}/a.jsonl`;
	if (firstPrompt === null) storage.writeTextSync(file, "not json at all\n");
	else writeSession(storage, file, firstPrompt);
	return { storage, file, readSpy: spyOn(storage, "readTextSlices") };
}

describe("session listing scan cache", () => {
	it("serves an unchanged file from cache without re-reading it", async () => {
		const { storage, readSpy } = setup("first prompt");
		const first = await listSessions(SESSION_DIR, storage);
		expect(first.map(s => s.id)).toEqual(["cache-id"]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual(first);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	it("caches negative results for unparseable files", async () => {
		const { storage, readSpy } = setup(null);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	// Size change: the active session growing. Same size, newer mtime: updateSessionTitle's in-place slot rewrite
	// (MemorySessionStorage stamps Date.now on write; advance the clock instead of sleeping).
	it.each([
		["size changes", "short", "a much longer replacement prompt"],
		["mtime changes even at identical size", "same-length", "SAME-LENGTH"],
	])("invalidates when the file's %s", async (_name, before, after) => {
		const { storage, file, readSpy } = setup(before);
		await listSessions(SESSION_DIR, storage);
		const nowSpy = spyOn(Date, "now").mockReturnValue(Date.now() + 10);
		writeSession(storage, file, after);
		nowSpy.mockRestore();
		expect((await listSessions(SESSION_DIR, storage))[0]?.firstMessage).toBe(after);
		expect(readSpy).toHaveBeenCalledTimes(2);
	});

	it("opens on recent unindexed rows, then reuses a large directory's prompts on reopen", async () => {
		const storage = new MemorySessionStorage();
		const pinned = new Set<string>();
		// Just over the old cache's 4096-file limit.
		const count = 4100;
		for (let i = 0; i < count; i++) writeSession(storage, `${SESSION_DIR}/${i}.jsonl`, `prompt ${i}`);
		const readSpy = spyOn(storage, "readTextSlices");
		const first = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(first.sessions.length).toBeGreaterThan(0);
		expect(first.sessions.length).toBeLessThan(count);
		expect(await first.complete).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count);

		const revisedPath = `${SESSION_DIR}/0.jsonl`;
		writeSession(storage, revisedPath, "update this session");
		const reopened = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(reopened.sessions.find(s => s.path === `${SESSION_DIR}/17.jsonl`)?.firstMessage).toBe("prompt 17");
		const revised = await reopened.complete;
		expect(revised.find(s => s.path === revisedPath)?.firstMessage).toBe("update this session");
		expect(revised).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count + 1);
	});

	it("does not report an empty scope when recent files are all hidden", async () => {
		const storage = new MemorySessionStorage();
		const older = `${SESSION_DIR}/older.jsonl`;
		const clock = spyOn(Date, "now").mockReturnValue(1);
		writeSession(storage, older, "still resumable");
		clock.mockReturnValue(2);
		for (let i = 0; i < 64; i++) {
			storage.writeTextSync(
				`${SESSION_DIR}/${i}.jsonl`,
				`${JSON.stringify({ type: "session", id: `stub-${i}` })}\n`,
			);
		}
		clock.mockRestore();

		const listing = await listSessionsForPicker(SESSION_DIR, storage, new Set());
		expect(listing.sessions.map(s => s.path)).toEqual([older]);
		expect((await listing.complete).map(s => s.path)).toEqual([older]);
	});
});

const RESUME_ID = "01a23741-2f00-7542-aa6c-4ef0faa40b37";
const RESUME_NAME = `2026-06-27T00-00-00-000Z_${RESUME_ID}.jsonl`;

function resumeTranscript(id: string, extra: object = {}): string {
	return `${JSON.stringify({ type: "session", id, cwd: "/repo", timestamp: "2026-06-27T00:00:00.000Z", ...extra })}\n`;
}

async function sqlResumeFixture() {
	const client = new SQL("sqlite::memory:");
	const queries: { sql: string; values?: unknown[] }[] = [];
	const tracked: SqlSessionStorageClient = {
		options: { adapter: "sqlite" },
		async unsafe(sql, values) {
			queries.push({ sql, values });
			return client.unsafe(sql, values);
		},
		transaction: callback => client.transaction(transaction => callback(transaction)),
	};
	return { client, queries, storage: await SqlSessionStorage.create({ client: tracked }) };
}

describe("bounded explicit session resume", () => {
	it.each([RESUME_ID, "01a23741", RESUME_ID.toUpperCase(), "2026-06-27T00-00"])(
		"reads only the named session for key %s among unrelated transcripts",
		async key => {
			const storage = new MemorySessionStorage();
			for (let i = 0; i < 80; i++) {
				storage.writeTextSync(
					`${SESSION_DIR}/2026-06-28T00-00-00-000Z_unrelated-${i}.jsonl`,
					resumeTranscript(`unrelated-${i}`),
				);
			}
			const file = `${SESSION_DIR}/${RESUME_NAME}`;
			storage.writeTextSync(file, resumeTranscript(RESUME_ID, { origin: "chrome" }));
			const reads = spyOn(storage, "readTextSlices");
			const scans = spyOn(storage, "scanLines");
			expect(await resolveResumableSession(key, "/repo", SESSION_DIR, storage)).toMatchObject({
				scope: "local",
				session: { path: file, id: RESUME_ID },
			});
			expect(reads).toHaveBeenCalledTimes(1);
			expect(scans).not.toHaveBeenCalled();
		},
	);

	it("reads no transcript last written before a missing session id was minted", async () => {
		const storage = new MemorySessionStorage();
		// RESUME_ID is a UUIDv7: its first 48 bits are the millisecond it was created.
		const mintedAt = Number.parseInt(RESUME_ID.replaceAll("-", "").slice(0, 12), 16);
		const clock = spyOn(Date, "now").mockReturnValue(mintedAt - 7 * 86_400_000);
		try {
			for (let i = 0; i < 40; i++) {
				storage.writeTextSync(`${SESSION_DIR}/before-${i}.jsonl`, resumeTranscript(`before-${i}`));
			}
			clock.mockReturnValue(mintedAt + 60_000);
			storage.writeTextSync(`${SESSION_DIR}/after.jsonl`, resumeTranscript("after"));
		} finally {
			clock.mockRestore();
		}
		const prefixes = spyOn(storage, "readTextPrefixes");
		expect(await resolveResumableSession(RESUME_ID, "/repo", SESSION_DIR, storage)).toBeUndefined();
		expect(prefixes.mock.calls.flatMap(([files]) => files)).toEqual([`${SESSION_DIR}/after.jsonl`]);
	});
	it("chooses the newest named prefix match without reading unrelated files", async () => {
		const storage = new MemorySessionStorage();
		const older = `${SESSION_DIR}/2026-06-27T00-00-00-000Z_prefix-old.jsonl`;
		const newer = `${SESSION_DIR}/2026-06-28T00-00-00-000Z_prefix-new.jsonl`;
		const clock = spyOn(Date, "now").mockReturnValue(1);
		try {
			storage.writeTextSync(older, resumeTranscript("prefix-old"));
			clock.mockReturnValue(2);
			storage.writeTextSync(newer, resumeTranscript("prefix-new"));
			storage.writeTextSync(`${SESSION_DIR}/unrelated.jsonl`, resumeTranscript("unrelated"));
		} finally {
			clock.mockRestore();
		}
		const reads = spyOn(storage, "readTextSlices");
		expect((await resolveResumableSession("prefix", "/repo", SESSION_DIR, storage))?.session.path).toBe(newer);
		expect(reads).toHaveBeenCalledTimes(2);
	});

	it("does not scan a named transcript to recover display text hidden behind a large record", async () => {
		const storage = new MemorySessionStorage();
		const file = `${SESSION_DIR}/${RESUME_NAME}`;
		storage.writeTextSync(
			file,
			resumeTranscript(RESUME_ID) + JSON.stringify({ type: "custom", payload: "x".repeat(70_000) }) + "\n",
		);
		const reads = spyOn(storage, "readTextSlices");
		const scans = spyOn(storage, "scanLines");
		expect((await resolveResumableSession(RESUME_ID, "/repo", SESSION_DIR, storage))?.session.path).toBe(file);
		expect(reads).toHaveBeenCalledTimes(1);
		expect(scans).not.toHaveBeenCalled();
	});

	it.each(["renamed.jsonl", "2026-06-29T00-00-00-000Z_replacement-id.jsonl"])(
		"batches header-ID aliases on a filename miss and stops at the first matching batch: %s",
		async renamedName => {
			const { client, storage, queries } = await sqlResumeFixture();
			try {
				for (let i = 0; i < 513; i++) {
					await storage.writeText(
						`${SESSION_DIR}/2026-06-28T00-00-00-000Z_unrelated-${i}.jsonl`,
						resumeTranscript(`unrelated-${i}`),
					);
				}
				queries.length = 0;
				expect(await resolveResumableSession(RESUME_ID, "/repo", SESSION_DIR, storage)).toBeUndefined();
				expect(queries).toHaveLength(3);
				for (const { sql, values } of queries) {
					expect(sql).toMatch(/WHERE path IN/);
					expect(values?.[0]).toBe(4096);
					expect(values!.length).toBeLessThanOrEqual(257);
				}
				const renamed = `${SESSION_DIR}/${renamedName}`;
				await storage.writeText(renamed, resumeTranscript(RESUME_ID));
				queries.length = 0;
				expect((await resolveResumableSession(RESUME_ID, "/repo", SESSION_DIR, storage))?.session.path).toBe(
					renamed,
				);
				expect(queries).toHaveLength(1);
				expect(queries[0]!.sql).toMatch(/WHERE path IN/);
			} finally {
				await client.end();
			}
		},
	);

	it("resolves remote-only global filenames only when cross-directory fallback is allowed", async () => {
		const { client, storage, queries } = await sqlResumeFixture();
		try {
			const localDir = path.join(getSessionsDir(), "local-project");
			const remoteFile = path.join(getSessionsDir(), "remote-project", RESUME_NAME);
			await storage.writeText(`${localDir}/current.jsonl`, resumeTranscript("local-id"));
			await storage.writeText(remoteFile, resumeTranscript(RESUME_ID, { origin: "chrome" }));
			queries.length = 0;
			expect(
				(await resolveResumableSession(RESUME_ID, "/repo", path.dirname(remoteFile), storage))?.session.path,
			).toBe(remoteFile);
			expect(queries).toHaveLength(1);
			queries.length = 0;
			expect(await resolveResumableSession(RESUME_ID, "/repo", localDir, storage)).toBeUndefined();
			expect(queries).toHaveLength(1);
			queries.length = 0;
			expect(
				await resolveResumableSession(RESUME_ID, "/repo", localDir, storage, { allowGlobalFallback: true }),
			).toMatchObject({
				scope: "global",
				session: { path: remoteFile, id: RESUME_ID },
			});
			expect(queries).toHaveLength(2);
		} finally {
			await client.end();
		}
	});

	it.each(["not a session\n", resumeTranscript("replacement-id"), resumeTranscript(RESUME_ID)])(
		"follows a remote continuation when the named original was replaced: %s",
		async replacement => {
			const { client, storage } = await sqlResumeFixture();
			const previous = await resolveSessionStorage();
			setSessionStorageForTesting(storage);
			try {
				const original = `${SESSION_DIR}/${RESUME_NAME}`;
				const continuation = `${SESSION_DIR}/2026-06-28T00-00-00-000Z_continued-id.jsonl`;
				await storage.writeText(original, replacement);
				await storage.writeText(
					continuation,
					resumeTranscript("continued-id", { continuationOf: RESUME_ID }) +
						`${JSON.stringify({ type: "message", id: "new-turn", timestamp: "2026-06-28T00:00:00.000Z", message: { role: "user", content: "continued" } })}\n`,
				);
				for (let i = 0; i < 80; i++) {
					await storage.writeText(
						`${SESSION_DIR}/2026-06-29T00-00-00-000Z_other-${i}.jsonl`,
						resumeTranscript(`other-${i}`),
					);
				}
				const scans = spyOn(storage, "scanLines");
				const reads = spyOn(storage, "readTextSlices");
				expect(await resolveResumeTarget(RESUME_ID, "/repo", SESSION_DIR)).toMatchObject({
					session: { path: continuation, id: "continued-id" },
					continuation: { from: original },
				});
				expect(scans).not.toHaveBeenCalled();
				expect(reads.mock.calls.every(([file]) => file === original || file === continuation)).toBe(true);
			} finally {
				setSessionStorageForTesting(previous);
				await client.end();
			}
		},
	);
});
