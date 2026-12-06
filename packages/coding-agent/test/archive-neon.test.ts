import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createArchivePrelude } from "../src/archive/prelude-definition";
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
it("keeps stored session detail and filtered message record shapes", async () => {
	const detail = await call<{ id: string; file: string; messages: number; prompts: ArchivePrompt[] }>({ action: "session", id });
	expect([detail.id, detail.file, detail.messages]).toEqual([id, file, 3]);
	expect(detail.prompts.map(entry => entry.text)).toEqual([prompt]);
	const messages = await call<{ kind: string; text: string; args: unknown; tool: unknown }[]>({ action: "messages", id, kinds: ["user"], limit: 1 });
	expect(messages.map(record => [record.kind, record.text, record.args, record.tool])).toEqual([["user", prompt, null, null]]);
});

it("applies project scope before limiting durable search results", async () => {
	expect(await call({ action: "search", query: "rewrite", project: "/other-project", limit: 1 })).toEqual([]);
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
