import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readTranscriptRevision, revisionQueries } from "@oh-my-pi/pi-coding-agent/session/sql-session-revision-cache";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const db = new PGlite();
let cache: TempDir;
let inherited: string | undefined;
/** Every row the database has sent back, serialized. */
let received = "";

type Runner = Pick<PGlite, "query">;
const executor = (run: Runner): SqlSessionStorageTransaction => ({
	async unsafe(query, values) {
		const { rows } = await run.query(query, values);
		received += JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? String(value) : value));
		return rows;
	},
});
const client: SqlSessionStorageClient = {
	...executor(db),
	options: { adapter: "postgres" },
	async transaction(callback) {
		await db.transaction(async tx => callback(executor(tx)));
	},
};

/** A separate consumer of the same store and cache, as a resumed process is. */
const consumer = () => SqlSessionStorage.create({ client });

async function readCounting(file: string): Promise<{ text: string; received: string }> {
	const storage = await consumer();
	received = "";
	const text = await storage.readText(file);
	return { text, received };
}

const blobs = async () => (await fs.readdir(cache.path())).filter(name => /^[0-9a-f]{64}$/.test(name));
const OLD = `{"type":"message","text":"FIRST-BODY héllo"}\n`;
const NEW = `{"type":"message","text":"APPENDED-BODY"}\n`;

beforeAll(() => {
	inherited = process.env.OMP_TRANSCRIPT_CACHE_DIR;
});
beforeEach(() => {
	cache = TempDir.createSync("@omp-revision-cache-");
	process.env.OMP_TRANSCRIPT_CACHE_DIR = cache.path();
});
afterEach(async () => {
	await cache.remove();
});
afterAll(async () => {
	if (inherited === undefined) delete process.env.OMP_TRANSCRIPT_CACHE_DIR;
	else process.env.OMP_TRANSCRIPT_CACHE_DIR = inherited;
	await db.close();
});

describe("PostgreSQL transcript reads through the revision cache", () => {
	it("transfers no body to a second consumer of an unchanged revision", async () => {
		await (await consumer()).writeText("/unchanged", OLD);
		expect((await readCounting("/unchanged")).text).toBe(OLD);
		const second = await readCounting("/unchanged");
		expect(second.text).toBe(OLD);
		expect(second.received).not.toContain("FIRST-BODY");
		const [blob] = await blobs();
		expect((await fs.stat(path.join(cache.path(), blob!))).mode & 0o777).toBe(0o600);
	});

	it("writes nothing and keeps full reads as before when OMP_TRANSCRIPT_CACHE_DIR is unset", async () => {
		const home = TempDir.createSync("@omp-revision-cache-home-");
		const previousXdg = process.env.XDG_CACHE_HOME;
		const previousHome = process.env.HOME;
		try {
			delete process.env.OMP_TRANSCRIPT_CACHE_DIR;
			process.env.XDG_CACHE_HOME = home.path();
			process.env.HOME = home.path();
			await (await consumer()).writeText("/uncached", OLD);
			const first = await readCounting("/uncached");
			expect(first.text).toBe(OLD);
			expect(first.received).toContain("FIRST-BODY");
			const second = await readCounting("/uncached");
			expect(second.text).toBe(OLD);
			// Before the branch every full read transferred the body and kept no copy on disk.
			expect(second.received).toContain("FIRST-BODY");
			expect(await fs.readdir(home.path())).toEqual([]);
		} finally {
			if (previousXdg === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = previousXdg;
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			await home.remove();
		}
	});

	it("transfers only the appended entries of a revision that grew", async () => {
		const storage = await consumer();
		await storage.writeText("/grown", OLD);
		await readCounting("/grown");
		const writer = storage.openWriter("/grown");
		await writer.append(NEW);
		await writer.close();
		const grown = await readCounting("/grown");
		expect(grown.text).toBe(OLD + NEW);
		expect(grown.received).toContain("APPENDED-BODY");
		expect(grown.received).not.toContain("FIRST-BODY");
	});

	it("reads a rewrite of the same length instead of serving the cached copy", async () => {
		await (await consumer()).writeText("/rewritten", OLD);
		await readCounting("/rewritten");
		const rewritten = OLD.replace("FIRST-BODY", "OTHER-BODY");
		await (await consumer()).writeText("/rewritten", rewritten);
		expect((await readCounting("/rewritten")).text).toBe(rewritten);
	});

	it("proves a blob another reader stored without a path index, transferring no body", async () => {
		await (await consumer()).writeText("/unindexed", OLD);
		await readCounting("/unindexed");
		await fs.rm(path.join(cache.path(), "paths"), { recursive: true });
		const again = await readCounting("/unindexed");
		expect(again.text).toBe(OLD);
		expect(again.received).not.toContain("FIRST-BODY");
	});

	it("refetches a damaged blob", async () => {
		await (await consumer()).writeText("/damaged", OLD);
		await readCounting("/damaged");
		const [blob] = await blobs();
		await Bun.write(path.join(cache.path(), blob!), OLD.replace("FIRST-BODY", "WRONG-BODY"));
		expect((await readCounting("/damaged")).text).toBe(OLD);
	});

	it("reads a large transcript the wide way once, then from the cache", async () => {
		const storage = await consumer();
		await storage.writeText("/large", OLD);
		let stored = OLD;
		let wideReads = 0;
		const read = () =>
			readTranscriptRevision(
				{
					client,
					queries: revisionQueries("omp_session_files", "omp_session_files_entries"),
					largeBytes: NEW.length - 1,
					readLarge: async () => {
						wideReads++;
						return stored;
					},
				},
				"/large",
			);
		expect(await read()).toBe(OLD);
		expect(await read()).toBe(OLD);
		expect(wideReads).toBe(1);
		// A cached prefix does not keep a large suffix on the single connection.
		const writer = storage.openWriter("/large");
		await writer.append(NEW);
		await writer.close();
		stored = OLD + NEW;
		expect(await read()).toBe(stored);
		expect(wideReads).toBe(2);
	});
	it("does not index a large read when an append lands before the page read", async () => {
		const storage = await consumer();
		await storage.writeText("/raced", OLD);
		let appended = false;
		const read = () =>
			readTranscriptRevision(
				{
					client,
					queries: revisionQueries("omp_session_files", "omp_session_files_entries"),
					largeBytes: NEW.length - 1,
					readLarge: async () => {
						if (!appended) {
							appended = true;
							const writer = storage.openWriter("/raced");
							await writer.append(NEW);
							await writer.close();
						}
						return OLD + NEW;
					},
				},
				"/raced",
			);
		expect(await read()).toBe(OLD + NEW);
		const again = await readCounting("/raced");
		expect(again.text).toBe(OLD + NEW);
		expect(again.received).not.toContain("APPENDED-BODY");
	});

	it("resumes an unchanged session a second time without transferring its body", async () => {
		const header = `${JSON.stringify({ type: "session", version: 3, id: "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee", timestamp: "2026-01-01T00:00:00.000Z", cwd: cache.path() })}\n`;
		const message = (id: string, parentId: string | null, content: string) =>
			`${JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content, timestamp: 1 } })}\n`;
		// The marker sits past the bounded header window resume reads by design.
		const body = header + message("a1", null, "x".repeat(8192)) + message("a2", "a1", "RESUME-BODY-MARKER");
		const file = path.join(cache.path(), "resume.jsonl");
		await (await consumer()).writeText(file, body);
		const resume = async () => {
			const storage = await consumer();
			received = "";
			const session = await SessionManager.open(file, cache.path(), storage, { suppressBreadcrumb: true });
			const entries = JSON.stringify(session.getEntries());
			await session.close();
			return entries;
		};
		expect(await resume()).toContain("RESUME-BODY-MARKER");
		expect(await resume()).toContain("RESUME-BODY-MARKER");
		expect(received).not.toContain("RESUME-BODY-MARKER");
	});
	it("keeps inline legacy content behind the entries and reports an absent session", async () => {
		const storage = await consumer();
		await db.query("INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES ($1, $2, 1, 0)", [
			"/legacy",
			OLD,
		]);
		await storage.refresh();
		expect((await readCounting("/legacy")).text).toBe(OLD);
		const second = await readCounting("/legacy");
		expect(second.text).toBe(OLD);
		expect(second.received).not.toContain("FIRST-BODY");
		await db.query("DELETE FROM omp_session_files WHERE path = $1", ["/legacy"]);
		await expect(storage.readText("/legacy")).rejects.toThrow("ENOENT");
	});
});
