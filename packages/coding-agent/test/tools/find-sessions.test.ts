import { describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import type { FindSessionsDetails } from "../../src/tools/details/find";
import { FindTool } from "../../src/tools/jfind";
import { type FindToolInput, inferFindMode, resolveFindCall } from "../../src/tools/jfind/modes";
import {
	formatSessionSearch,
	rankSessionMessages,
	sessionGroups,
	sessionIdFromPath,
	sessionWindow,
} from "../../src/tools/jfind/sessions";
import { ToolError } from "../../src/tools/tool-errors";

const query =
	"Yesterday, i had a session look at unifying work of memory and tooling into a single session that was controlling deepseek. What's the resume command for that?";
const target = "01a28f90-0490-7786-8ea1-3bb9891a47e2";

function makeFind(): FindTool {
	return new FindTool({
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as ToolSession);
}

const text = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map(entry => entry.text ?? "").join("\n");

describe("find session mode", () => {
	it("routes a session scope ahead of every file mode and requires a description", () => {
		expect(inferFindMode({ path: "session://" })).toBe("sessions");
		expect(inferFindMode({ path: " SESSION://?since=today", pattern: "x" })).toBe("sessions");
		expect(inferFindMode({ path: "src", query: "memory" })).toBe("semantic");
		expect(resolveFindCall({ path: "session://?since=yesterday", query: "deepseek memory" })).toEqual({
			mode: "sessions",
			notes: [],
		});
		expect(() => resolveFindCall({ path: "session://" })).toThrow(/needs `query`/);
	});

	it("reports arguments a session lookup does not use and lists the lookup for an empty call", () => {
		const { notes } = resolveFindCall({ path: "session://", query: "memory", limit: 5, glob: "*.ts" });
		expect(notes).toHaveLength(2);
		expect(notes.join("\n")).toContain("does not apply to sessions mode");
		expect(() => resolveFindCall({})).toThrow(/session:\/\//);
	});
});

describe("past session ranking", () => {
	it("ranks a consolidation request above repeated generic mentions and pasted instructions", () => {
		const groups = sessionGroups(query);
		expect(groups.map(group => group.term)).toEqual(["unifying", "memory", "tooling", "controlling", "deepseek"]);
		const hits = rankSessionMessages(
			[
				{ id: "target", atMs: 1, text: "Use openscale deepseek subagents for this." },
				{
					id: "target",
					atMs: 2,
					text: "Consolidating this under one agent: memory, harness control, self improvement.",
				},
				...Array.from({ length: 20 }, (_, i) => ({
					id: "repetition",
					atMs: 10 + i,
					text: "memory tooling deepseek",
				})),
				{ id: "paste", atMs: 40, text: `<file path="notes">${query}</file>` },
				{ id: "paste", atMs: 41, text: "Rewrite the ticket." },
				{ id: "current", atMs: 42, text: query },
			],
			groups,
			"current",
		);
		expect(hits.map(hit => hit.id)).toEqual(["target", "repetition"]);
		expect(hits[0]?.resume).toContain("--resume target");
	});

	it("extracts the full resume ID from cross-host paths, not the archive row ID", () => {
		expect(sessionIdFromPath(`/Users/z/.omp/agent/sessions/-tmp/2026-12-19T18-28-29-968Z_${target}.jsonl`)).toBe(
			target,
		);
		expect(sessionIdFromPath("/tmp/transcript.jsonl")).toBeUndefined();
	});

	it("retains short and literal query terms and scores matches past character 500", () => {
		const groups = sessionGroups("ui sql controlling");
		expect(groups.map(group => group.term)).toEqual(["ui", "sql", "controlling"]);
		const hits = rankSessionMessages(
			[{ id: "late", atMs: 1, text: `${"x".repeat(800)} ui sql controlling` }],
			groups,
		);
		expect(hits[0]?.matched).toBe(3);
		expect(hits[0]?.excerpt).toContain("ui sql controlling");
	});

	it("formats empty results without inventing a resume command", () => {
		const window = sessionWindow("session://", "memory", new Date("2026-12-20T18:00:00Z"));
		expect(formatSessionSearch("memory", { window, hits: [] })).toContain("No past session matched");
		expect(formatSessionSearch("memory", { window, hits: [] })).not.toContain("--resume");
	});
});

describe("past session window", () => {
	it("uses yesterday from either the session URL or the user's sentence", () => {
		const now = new Date(2026, 11, 20, 12);
		const fromUrl = sessionWindow("session://?since=yesterday", "deepseek", now);
		const fromQuery = sessionWindow("session://", query, now);
		expect(fromQuery).toEqual(fromUrl);
		expect(fromUrl.sinceMs).toBe(new Date(2026, 11, 19).getTime());
		expect(fromUrl.untilMs).toBe(new Date(2026, 11, 20).getTime());
	});

	it("validates calendar dates and applies independent exclusive upper bounds", () => {
		const now = new Date(2026, 11, 20, 12);
		const since = sessionWindow("session://?since=2026-12-10", "deepseek", now);
		expect(since.sinceMs).toBe(new Date(2026, 11, 10).getTime());
		expect(since.untilMs).toBe(now.getTime() + 1);
		const until = sessionWindow("session://?until=2026-12-18", "yesterday deepseek", now);
		expect(until.untilMs).toBe(new Date(2026, 11, 18).getTime());
		expect(() => sessionWindow("session://?since=2026-02-30", "deepseek", now)).toThrow(/Invalid/);
		expect(() => sessionWindow("session://?since=2026-13-45", "deepseek", now)).toThrow(/Invalid/);
		expect(() => sessionWindow("session://?since=unknown", "deepseek", now)).toThrow(/Invalid/);
		expect(() => sessionWindow("session://?until=2026-12-40", "deepseek", now)).toThrow(/until/);
		expect(() => sessionWindow("session://?since=2026-12-19&until=2026-12-19", "deepseek", now)).toThrow(/exclusive/);
	});

	it("uses calendar boundaries across daylight-saving transitions", () => {
		for (const [month, day] of [
			[2, 9],
			[10, 2],
		]) {
			const now = new Date(2026, month!, day!, 12);
			const window = sessionWindow("session://?since=yesterday", "deepseek", now);
			expect(window.sinceMs).toBe(new Date(2026, month!, day! - 1).getTime());
			expect(window.untilMs).toBe(new Date(2026, month!, day!).getTime());
		}
	});
});

describe("find tool session lookup", () => {
	it("answers a query with no distinctive words without opening the database", async () => {
		const params: FindToolInput = {
			path: "session://?since=2020-01-01&until=2020-01-02",
			query: " a ",
			grep_keywords: [],
		};
		const result = await makeFind().execute("session", params);
		expect(result.details).toMatchObject({
			mode: "sessions",
			query: "a",
			hits: [],
			note: "The query had no distinctive words.",
			window: { sinceMs: new Date(2020, 0, 1).getTime(), untilMs: new Date(2020, 0, 2).getTime() },
		});
		expect(text(result)).toContain('No past session matched "a"');
		expect(text(result)).not.toContain("--resume");
	});

	it("reports an invalid window as a tool error but preserves the caller's abort reason", async () => {
		const find = makeFind();
		const params: FindToolInput = { path: "session://?since=not-a-date", query: "retry" };
		await expect(find.execute("invalid-session", params)).rejects.toBeInstanceOf(ToolError);
		await expect(find.execute("invalid-session-message", params)).rejects.toThrow(/Invalid session `since`/);
		const reason = new Error("caller cancelled session lookup");
		const controller = new AbortController();
		controller.abort(reason);
		await expect(find.execute("aborted-session", params, controller.signal)).rejects.toBe(reason);
	});

	it("needs only read approval and keys no filesystem scope", () => {
		const find = makeFind();
		expect(find.approval({ path: "session://?since=yesterday", query: "retry" })).toBe("read");
		expect(find.approvalCacheTargets({ path: "session://", query: "retry" })).toBeUndefined();
	});

	it.skipIf(!process.env.SESSIONS_DB_URL)(
		"finds the remembered consolidation session and its resume command",
		async () => {
			const params: FindToolInput = { path: "session://?since=2026-12-19&until=2026-12-20", query };
			const result = await makeFind().execute("live-session-lookup", params);
			const details = result.details as FindSessionsDetails;
			expect(details.mode).toBe("sessions");
			expect(details.hits[0]?.id).toBe(target);
			expect(text(result)).toContain(`--resume ${target}`);
		},
		30000,
	);
});
