import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createArchivePrelude } from "../src/archive/prelude-definition";
import { backfillArchivePath, installArchiveIndex } from "../src/archive/archive-index";
import { Settings } from "../src/config/settings";
import { HistoryStorage } from "../src/session/history-storage";
import { closeSessionIndex } from "../src/session/session-index";
import type { ArchiveSearchHit, ArchivePrompt, ArchiveSession } from "../src/archive/archive";
import type { ArchiveTranscript } from "../src/archive/transcript";
import type { ToolSession } from "../src/tools";
import { setAgentDir } from "@oh-my-pi/pi-utils";

const id = "01a24325-5942-7634-b939-df5e79bd0234";
const file = `/Users/other/.omp/agent/sessions/-work/2026-12-04T10-00-00-000Z_${id}.jsonl`;
const start = "2026-12-04T10:00:00.000Z";
const prompt = "Can we rewrite responses non-sequentially?";
const reply = "Use response replacement, not sequential appends.";
const lines = [
	{ type: "session", version: 3, id, cwd: "/work", timestamp: start },
	{ type: "message", id: "u", timestamp: start, message: { role: "user", content: prompt } },
	{
		type: "message",
		id: "a",
		timestamp: start,
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "private" },
				{ type: "text", text: reply },
			],
			stopReason: "stop",
		},
	},
	{
		type: "message",
		id: "r",
		timestamp: start,
		message: { role: "toolResult", content: [{ type: "text", text: "not searchable tool payload" }] },
	},
].map(x => JSON.stringify(x) + "\n");
let root: string;
const previous = process.env.PI_CODING_AGENT_DIR;
const previousDsn = process.env.SESSIONS_DB_URL;
const fixture = {
	async unsafe(sql: string, values: unknown[] = []) {
		if (sql.includes("FROM unnest")) {
			expect(values[0]).toEqual([file]);
			return [
				{ path: file, header: lines[0], messages: 3, role: "user", at: start, text: prompt },
				{ path: file, header: lines[0], messages: 3, role: "assistant", at: start, text: reply },
			];
		}
		if (sql.includes("omp_archive_coverage")) return [];
		if (sql.includes("FROM public.omp_session_files_entries")) {
			expect(values).toContain(file);
			return lines.map((line, index) => ({ seq: index + 1, line, messages: 3 }));
		}
		if (sql.includes("FROM public.omp_session_files"))
			return [{ path: file, mtime_ms: Date.parse(start), title: "Response rewriting", content: "" }];
		throw new Error(`Unexpected archive SQL: ${sql}`);
	},
};
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-neon-"));
	setAgentDir(root);
	delete process.env.SESSIONS_DB_URL;
});
afterEach(() => {
	HistoryStorage.close();
	closeSessionIndex();
	if (previous) setAgentDir(previous);
	else delete process.env.PI_CODING_AGENT_DIR;
	if (previousDsn) process.env.SESSIONS_DB_URL = previousDsn;
	fs.rmSync(root, { recursive: true, force: true });
});
async function call<T>(action: Record<string, unknown>): Promise<T> {
	const session = { cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession;
	const prelude = createArchivePrelude(session, fixture);
	return (await prelude.invoke(action, { session, toolCallId: "archive-neon" })).details as T;
}
it("lists and searches stored sessions without downloading their bodies", async () => {
	const db = new PGlite();
	const received: string[] = [];
	const port = {
		async unsafe(sql: string, values: unknown[] = []) {
			if (!values.length) {
				await db.exec(sql);
				return [];
			}
			const { rows } = await db.query<Record<string, unknown>>(sql, values);
			received.push(JSON.stringify(rows));
			return rows;
		},
	};
	const session = { cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession;
	const prelude = createArchivePrelude(session, port);
	const run = async <T>(action: Record<string, unknown>): Promise<T> =>
		(await prelude.invoke(action, { session, toolCallId: "archive-pg" })).details as T;
	const store = async (sessionId: string, mtime: number, turns: ["user" | "assistant", string][]) => {
		const stored = `/sessions/2026-12-04T10-00-00-000Z_${sessionId}.jsonl`;
		const header = { type: "session", version: 3, id: sessionId, cwd: "/work", timestamp: start };
		const body = turns.map(([role, text], index) => ({
			type: "message",
			id: `${index}`,
			timestamp: start,
			message: { role, content: text, stopReason: "stop" },
		}));
		// The header is an appended line; the turns stay in the catalog row's own body.
		const content = body.map(entry => `${JSON.stringify(entry)}\n`).join("");
		await db.query("INSERT INTO omp_session_files VALUES($1,$2,$3,$4,NULL)", [stored, content, 10, mtime]);
		await db.query("INSERT INTO omp_session_files_entries VALUES($1,1,$2)", [stored, `${JSON.stringify(header)}\n`]);
		await backfillArchivePath(port, stored);
	};
	const answered = "11111111-1111-1111-1111-111111111111";
	const accented = "22222222-2222-2222-2222-222222222222";
	const unanswered = "33333333-3333-3333-3333-333333333333";
	try {
		await db.exec(
			"CREATE TABLE omp_session_files(path text PRIMARY KEY,content text NOT NULL,byte_len bigint NOT NULL,mtime_ms bigint NOT NULL,title text);CREATE TABLE omp_session_files_entries(path text,seq bigint,line text,PRIMARY KEY(path,seq));",
		);
		await installArchiveIndex(port);
		const at = Date.parse(start);
		await store(answered, at + 3, [
			["user", "Please rotate the gateway token"],
			["assistant", "Rotated."],
		]);
		await store(accented, at + 2, [
			["user", "Meet at the Café"],
			["assistant", "Noted."],
		]);
		await store(unanswered, at + 1, [["user", "nobody answered this gateway question"]]);
		received.length = 0;

		const sessions = await run<ArchiveSession[]>({ action: "sessions", project: "*" });
		expect(sessions.map(x => [x.id, x.messages])).toEqual([
			[answered, 2],
			[accented, 2],
		]);
		expect(await run<unknown[]>({ action: "projects" })).toMatchObject([{ path: "/work", sessions: 2 }]);
		// Neither listing needs message text, so none leaves the store.
		expect(received.join()).not.toContain("gateway");

		const hits = async (query: string) =>
			(await run<ArchiveSearchHit[]>({ action: "search", query, project: "*" })).map(x => x.id);
		expect(await hits("GATE tok")).toEqual([answered]);
		// Text that cannot match stays in the store; accented text is folded here, so it is always read.
		expect(received.join()).not.toContain("Noted.");
		expect(await hits("cafe")).toEqual([accented]);
		expect(await hits("gateway")).toEqual([answered, unanswered]);
		const prompts = await run<ArchivePrompt[]>({ action: "prompts", query: "cafe", project: "*" });
		expect(prompts.map(x => x.text)).toEqual(["Meet at the Café"]);
		// A catalog body would arrive as serialized entries.
		expect(received.join()).not.toContain("stopReason");

		// Reading one session still hydrates its own body, and only its own.
		received.length = 0;
		const transcript = await run<ArchiveTranscript>({ action: "transcript", id: answered, budget: 10000 });
		expect(transcript.text).toContain("rotate the gateway token");
		expect(received.join()).not.toContain("Meet at the");
	} finally {
		await db.close();
	}
});
it("discovers stored messages beyond an empty catalog body through native archive search", async () => {
	const records = await call<ArchiveSearchHit[]>({
		action: "search",
		query: "rewrite",
		project: "*",
		since: "2026-12-04",
	});
	expect(records.map(x => [x.id, x.messages, x.matches[0].source])).toEqual([[id, 3, "user"]]);
});
it("reads a cross-host transcript by id and preserves the durable storage path", async () => {
	const transcript = await call<ArchiveTranscript>({ action: "transcript", id, budget: 10000 });
	expect(transcript.file).toBe(file);
	expect(transcript.text).toContain("rewrite responses non-sequentially");
});
it("finds stored user prompts and does not mistake tool output for conversation", async () => {
	const prompts = await call<ArchivePrompt[]>({ action: "prompts", query: "non-sequential", project: "*" });
	expect(prompts.map(x => x.text)).toEqual([prompt]);
	expect(await call({ action: "search", query: "tool payload", project: "*" })).toEqual([]);
});
it("counts messages rather than text blocks in cross-host session listings", async () => {
	const sessions = await call<ArchiveSession[]>({ action: "sessions", project: "*" });
	expect(sessions.map(x => [x.id, x.messages, x.file])).toEqual([[id, 3, file]]);
});
it("reports missing projection coverage instead of returning a false empty search", async () => {
	const session = { cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession;
	const prelude = createArchivePrelude(session, {
		async unsafe(sql, values) {
			if (sql.includes("omp_archive_coverage")) return [{ path: file }];
			return fixture.unsafe(sql, values);
		},
	});
	await expect(
		prelude.invoke({ action: "search", query: "rewrite", project: "*" }, { session, toolCallId: "missing" }),
	).rejects.toThrow("coverage is incomplete");
});
it("does not hide a configured database outage behind local history", async () => {
	const session = { cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession;
	const prelude = createArchivePrelude(session, {
		async unsafe() {
			throw new Error("database unavailable");
		},
	});
	await expect(
		prelude.invoke({ action: "sessions", project: "*" }, { session, toolCallId: "outage" }),
	).rejects.toThrow("database unavailable");
});
