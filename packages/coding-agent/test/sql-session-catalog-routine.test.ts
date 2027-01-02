import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	listAllSessions,
	listAllSessionsForPicker,
	listSessionsForPicker,
	getRecentSessions,
	findMostRecentSession,
	findMostRecentNonEmptySession,
	resolveExplicitSessionId,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/** The guard's row budget is 500 here, so 800 rows in one project is over the limit. */
const BIG = 800;
const BUDGET = { maxRows: 500, maxBytes: 1_000_000 };
const root = getSessionsDir();
const big = path.join(root, "routine-big");
const small = path.join(root, "routine-small");
const id = (i: number) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
const file = (dir: string, i: number) => path.join(dir, `2026-01-01T00-00-00-000Z_${id(i)}.jsonl`);
const header = (i: number) =>
	`${JSON.stringify({ type: "session", version: 3, title: "synthetic é日本", id: id(i), timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" })}\n`;

const db = new SQL("sqlite::memory:");
const client = db as unknown as SqlSessionStorageClient;
const open = (dir: string) => SqlSessionStorage.create({ client, startupIndexDir: dir, catalogBudget: BUDGET });

beforeAll(async () => {
	const seed = await SqlSessionStorage.create({ client, startupIndexDir: small });
	for (let i = 0; i < BIG; i++) await seed.writeText(file(big, i), header(i));
	await seed.writeText(file(small, 900), header(900));
}, 60_000);

afterAll(() => db.close());

describe("guarded SQL catalog routine operations", () => {
	it("pages the current folder and reads recent/continue in an over-limit project", async () => {
		const storage = await open(big);
		const listing = await listSessionsForPicker(big, storage, new Set());
		expect(listing.sessions).toHaveLength(200);
		expect(listing.nextPage).toBeDefined();
		const next = await listing.nextPage!();
		expect(next.sessions).toHaveLength(200);
		expect(new Set([...listing.sessions, ...next.sessions].map(s => s.id)).size).toBe(400);
		const recent = await getRecentSessions(big, 2, storage);
		expect(recent).toHaveLength(2);
		expect(await findMostRecentSession(big, storage)).toBe(recent[0]!.path);
		expect(await findMostRecentNonEmptySession(big, storage)).toBe(recent[0]!.path);
	});

	it("pages loose and bucketed custom-root sessions without the global catalog", async () => {
		const custom = path.join(root, "..", "custom-catalog");
		const seed = await SqlSessionStorage.create({ client, startupIndexDir: small });
		await seed.writeText(file(custom, 990), header(990));
		await seed.writeText(file(path.join(custom, "bucket"), 991), header(991));
		const listing = await listAllSessionsForPicker(await open(small), new Set(), custom);
		expect(listing.sessions.map(s => s.id).sort()).toEqual([id(990), id(991)]);
		expect(listing.nextPage).toBeUndefined();
	});
	it("starts in an over-limit project and appends without a partial catalog", async () => {
		const storage = await open(big);
		await storage.writeText(file(big, 950), header(950));
		const writer = storage.openWriter(file(big, 3));
		await writer.append(header(3));
		await writer.close();
		expect(await storage.readText(file(big, 3))).toBe(header(3) + header(3));
		await expect(storage.ensureIndexed({ dir: big })).rejects.toMatchObject({ code: "SESSION_CATALOG_BUDGET" });
	});

	it("resumes an old session by exact id in an over-limit project", async () => {
		const storage = await open(big);
		const match = await resolveResumableSession(id(5), "/w", big, storage, { allowGlobalFallback: true });
		expect(match?.session.id).toBe(id(5));
		await expect(resolveExplicitSessionId(id(6), { sessionDir: big, resume: "local" }, storage)).resolves.toBe(
			"resume",
		);
		await expect(resolveResumableSession("no-such-session", "/w", big, storage)).rejects.toMatchObject({
			code: "SESSION_CATALOG_BUDGET",
		});
	});

	it("reports the budget, not a partial answer, for all-project reads past it", async () => {
		const budget = { code: "SESSION_CATALOG_BUDGET" };
		await expect(listAllSessions(await open(small))).rejects.toMatchObject(budget);
		await expect(
			resolveResumableSession("no-such-session", "/w", small, await open(small), { allowGlobalFallback: true }),
		).rejects.toMatchObject(budget);
	});

	it("lists everything, and misses an unknown id without error, when the catalog fits the budget", async () => {
		const storage = await SqlSessionStorage.create({
			client,
			startupIndexDir: small,
			catalogBudget: { maxRows: 5_000, maxBytes: 4_000_000 },
		});
		const miss = await resolveResumableSession("no-such-session", "/w", small, storage, {
			allowGlobalFallback: true,
		});
		expect(miss).toBeUndefined();
		expect((await listAllSessions(storage)).length).toBeGreaterThanOrEqual(BIG);
	});
});
it("merges sibling directories in bounded newest-first pages", async () => {
	const sibling = path.join(root, "routine-sibling");
	const seed = await open(small);
	await seed.writeText(file(sibling, 980), header(980));
	const listing = await listSessionsForPicker(big, await open(big), new Set(), [sibling, big]);
	expect(listing.sessions).toHaveLength(200);
	expect(listing.sessions.some(s => s.id === id(980))).toBe(true);
	const next = await listing.nextPage!();
	expect(new Set([...listing.sessions, ...next.sessions].map(s => s.id)).size).toBe(400);
	await seed.unlink(file(sibling, 980));
});

it("includes old pinned sessions on the first bounded folder and global pages", async () => {
	const pins = new Set([id(0)]);
	for (const listing of [
		await listSessionsForPicker(big, await open(big), pins),
		await listAllSessionsForPicker(await open(small), pins),
	]) {
		expect(listing.sessions.some(s => s.id === id(0))).toBe(true);
		const next = await listing.nextPage!();
		expect(next.sessions.some(s => s.id === id(0))).toBe(false);
	}
});
