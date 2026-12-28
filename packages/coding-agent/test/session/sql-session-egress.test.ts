import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageOptions,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const clients: SQL[] = [];
const tempDirs: TempDir[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

/** One in-memory database, with every statement run against it (and its row count) recorded. */
function database() {
	const sql = new SQL("sqlite::memory:");
	clients.push(sql);
	const statements: { query: string; rows: unknown[] }[] = [];
	const record = async (run: SQL, query: string, values?: unknown[]) => {
		const rows = await run.unsafe(query, values);
		statements.push({ query, rows: [...rows] });
		return rows;
	};
	const client: SqlSessionStorageClient = {
		options: { adapter: "sqlite" },
		unsafe: (query, values) => record(sql, query, values),
		transaction: callback =>
			sql.begin(tx => callback({ unsafe: (query, values) => record(tx as unknown as SQL, query, values) })),
	};
	const open = (options: Partial<SqlSessionStorageOptions> = {}) => SqlSessionStorage.create({ client, ...options });
	/** Bytes of session text the database has sent back since `from`. */
	const textBytesSince = (from: number) => JSON.stringify(statements.slice(from).map(s => s.rows)).length;
	const paths = async () =>
		(await sql.unsafe("SELECT path FROM omp_session_files ORDER BY path")).map((r: { path: string }) => r.path);
	return { statements, open, textBytesSince, paths };
}

const ID = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
const header = (id: string) =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" })}\n`;

describe("server-side content comparison", () => {
	const lines = [header(ID), `${"é".repeat(20_000)}\n`, "tail\n"];

	it("agrees with readText without transferring the content", async () => {
		const db = database();
		const storage = await db.open();
		const file = "/s/a.jsonl";
		await storage.writeText(file, lines.join(""));
		const from = db.statements.length;

		expect(await storage.matchesText(file, lines)).toBe(true);
		expect(await storage.matchesText(file, lines.slice(0, 2))).toBe(false);
		expect(await storage.matchesText(file, [...lines, "more\n"])).toBe(false);
		// Same byte length, different bytes.
		expect(await storage.matchesText(file, [lines[0]!, lines[1]!, "tali\n"])).toBe(false);
		expect(db.textBytesSince(from)).toBeLessThan(200);
		await expect(storage.matchesText("/s/missing.jsonl", lines)).rejects.toThrow("ENOENT");
	});

	it("reports another writer's appended row as a mismatch and a rewrite conflict", async () => {
		const db = database();
		const writer = await db.open();
		const other = await db.open();
		const file = "/s/a.jsonl";
		await writer.writeText(file, lines.join(""));
		await other.refresh();
		const appender = other.openWriter(file);
		await appender.append("theirs\n");
		const size = Buffer.byteLength(lines.join(""));
		const from = db.statements.length;

		expect(await writer.matchesText(file, lines)).toBe(false);
		await expect(writer.writeTextAtomic(file, "mine\n", { expectedSize: size })).rejects.toThrow(
			`expected ${size} bytes, found ${size + 7}`,
		);
		expect(db.textBytesSince(from)).toBeLessThan(400);
		expect((await other.readText(file)).endsWith("tail\ntheirs\n")).toBe(true);
	});
});

describe("fail-closed reopen", () => {
	it("downloads the transcript once", async () => {
		const db = database();
		const storage = await db.open();
		const file = path.join(getSessionsDir(), "-work", `2026-01-01T00-00-00-000Z_${ID}.jsonl`);
		await storage.writeText(file, header(ID) + `${"x".repeat(50_000)}\n`);
		const from = db.statements.length;

		const manager = await SessionManager.open(file, undefined, storage, { throwIfMissing: true });
		await manager.close();

		const wholeReads = db.statements.slice(from).filter(s => JSON.stringify(s.rows).includes("x".repeat(50_000)));
		expect(wholeReads).toHaveLength(1);
	});
});
describe("on-demand session index", () => {
	const root = getSessionsDir();
	const here = path.join(root, "-here");
	const there = path.join(root, "-there");
	const local = path.join(here, `2026-01-01T00-00-00-000Z_${ID}.jsonl`);
	const otherId = "0199ffff-bbbb-7ccc-8ddd-eeeeeeeeeeee";
	const remote = path.join(there, `2026-01-02T00-00-00-000Z_${otherId}.jsonl`);

	async function seeded() {
		const db = database();
		const seed = await db.open();
		await seed.writeText(local, header(ID));
		await seed.writeText(remote, header(otherId));
		return { db, storage: await db.open({ startupIndexDir: here }) };
	}

	it("indexes only the project at start and another directory when asked", async () => {
		const { storage } = await seeded();
		expect(storage.listFilesSync(root, "*/*.jsonl")).toEqual([local]);
		expect(await storage.exists(remote)).toBe(true);
		expect(await storage.readText(remote)).toBe(header(otherId));
		expect(storage.listFilesSync(there, "*.jsonl")).toEqual([remote]);
	});

	it("resolves another project's session by id without loading the whole catalog", async () => {
		const { db, storage } = await seeded();
		const from = db.statements.length;
		const match = await resolveResumableSession(otherId.slice(0, 8), "/work", here, storage, {
			allowGlobalFallback: true,
		});
		expect(match).toMatchObject({ scope: "global", session: { id: otherId, path: remote } });
		const catalogReads = db.statements.slice(from).filter(s => s.query.includes("title_updated_at FROM"));
		expect(catalogReads.every(s => s.query.includes("WHERE"))).toBe(true);
	});

	it("still finds a key that only a header names", async () => {
		const db = database();
		const seed = await db.open();
		const renamed = path.join(there, "current.jsonl");
		await seed.writeText(renamed, header(otherId));
		const storage = await db.open({ startupIndexDir: here });
		const match = await resolveResumableSession(otherId, "/work", here, storage, { allowGlobalFallback: true });
		expect(match?.session.path).toBe(renamed);
	});

	it("does not let an older row replace one written before the directory was loaded", async () => {
		const { storage } = await seeded();
		const writer = storage.openWriter(path.join(there, "new.jsonl"));
		await writer.append("x\n");
		await storage.ensureIndexed({ dir: there });
		expect(storage.listFilesSync(there, "*.jsonl").sort()).toEqual([remote, path.join(there, "new.jsonl")].sort());
	});
});

describe("temp-directory sessions", () => {
	it("keeps them on local disk and everything else in the store", async () => {
		const temp = TempDir.createSync("@omp-egress-");
		tempDirs.push(temp);
		const db = database();
		const storage = await db.open({ localTempPaths: true });
		const file = path.join("/tmp", path.basename(temp.path()), "s.jsonl");
		await fs.mkdir(path.dirname(file), { recursive: true });
		try {
			await storage.writeText(file, "one\n");
			const writer = storage.openWriter(file);
			await writer.append("two\n");
			await storage.writeText("/home/user/box/s.jsonl", "kept\n");

			expect(await db.paths()).toEqual(["/home/user/box/s.jsonl"]);
			expect(await Bun.file(file).text()).toBe("one\ntwo\n");

			const reopened = await db.open({ localTempPaths: true, startupIndexDir: path.dirname(file) });
			expect(reopened.statSync(file).size).toBe(8);
			expect(await reopened.matchesText(file, ["one\n", "two\n"])).toBe(true);
			await expect(reopened.writeTextAtomic(file, "x", { expectedSize: 3 })).rejects.toThrow("found 8");
		} finally {
			await fs.rm(path.dirname(file), { recursive: true, force: true });
		}
	});
});
