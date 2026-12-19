import { describe, expect, it } from "bun:test";
import { SessionManager, type ReadonlySessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";

function user(session: SessionManager, content: string): string {
	return session.appendMessage({ role: "user", content, timestamp: Date.now() });
}

function tool(session: SessionManager, toolCallId: string, toolName: string, details?: unknown, isError = false): void {
	session.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName,
		content: [],
		details,
		isError,
		timestamp: Date.now(),
	});
}

const options = { tool: ["write", "editor"], turn: "current" } as const;

describe("SessionManager.getToolLog", () => {
	it("returns successful changed native paths, excluding failures, unchanged files and other tools", () => {
		const session = SessionManager.inMemory(process.cwd());
		user(session, "current");
		tool(session, "write-1", "write", { resolvedPath: "/changed" });
		tool(session, "write-error", "write", { resolvedPath: "/failed" }, true);
		tool(session, "write-none", "write", { touchesNoFiles: true, resolvedPath: "/none" });
		tool(session, "write-missing", "write");
		tool(session, "write-unchanged", "write", { resolvedPath: "/same", changed: false });
		tool(session, "read-1", "read", { resolvedPath: "/read" });
		const changed = { path: "/a", diff: "diff", isError: false };
		tool(session, "editor-many", "editor", {
			perFileResults: [
				changed,
				{ path: "/b", diff: "", isError: false },
				{ path: "/c", diff: "diff", isError: true },
				{ diff: "diff" },
				{ path: "/invalid", diff: true },
				null,
			],
		});
		const single = { path: "/single", diff: "single diff", oldText: "old", newText: "new" };
		tool(session, "editor-single", "editor", single);
		tool(session, "editor-none", "editor", { path: "/unchanged", diff: "" });
		tool(session, "editor-error", "editor", { path: "/failed-single", diff: "diff" }, true);
		tool(session, "editor-batch-error", "editor", { perFileResults: [changed] }, true);
		const readonly: ReadonlySessionManager = session;
		expect(readonly.getToolLog(options)).toEqual([
			{ tool: "write", file: "/changed", toolCallId: "write-1", details: { resolvedPath: "/changed" } },
			{ tool: "editor", file: "/a", toolCallId: "editor-many", details: changed },
			{ tool: "editor", file: "/single", toolCallId: "editor-single", details: single },
		]);
		expect(session.getToolLog({ tool: ["write"], turn: "current" })).toEqual([
			{ tool: "write", file: "/changed", toolCallId: "write-1", details: { resolvedPath: "/changed" } },
		]);
		expect(session.getToolLog({ tool: [], turn: "current" })).toEqual([]);
		tool(session, "files-envelope", "editor", {
			files: [{ path: "/result", changed: true }, { path: "/same", changed: false }, { path: "/unknown" }],
		});
		expect(session.getToolLog(options).at(-1)).toMatchObject({ file: "/result", tool: "editor" });
	});

	it("follows the active branch and excludes older turns and abandoned siblings", () => {
		const session = SessionManager.inMemory(process.cwd());
		user(session, "old");
		tool(session, "old-call", "write", { resolvedPath: "/old" });
		const current = user(session, "current");
		tool(session, "abandoned", "write", { resolvedPath: "/abandoned" });
		session.branch(current);
		tool(session, "active", "write", { resolvedPath: "/active" });
		expect(session.getToolLog(options).map(entry => entry.file)).toEqual(["/active"]);
		user(session, "next");
		expect(session.getToolLog(options)).toEqual([]);
	});

	it("reconstructs the current branch journal from persisted entries after restart", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create(process.cwd(), "/session-tool-log", storage);
		user(session, "old");
		tool(session, "old", "write", { resolvedPath: "/old" });
		const turn = user(session, "current");
		tool(session, "before", "write", { resolvedPath: "/before" });
		session.appendCompaction("summary", undefined, turn, 100);
		tool(session, "after", "editor", { path: "/after", diff: "diff" });
		session.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "test",
			api: "anthropic-messages",
			content: [{ type: "text", text: "continued" }],
			stopReason: "stop",
			timestamp: Date.now(),
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const file = session.getSessionFile()!;
		await session.close();
		const resumed = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		try {
			expect(resumed.getToolLog(options).map(entry => entry.file)).toEqual(["/before", "/after"]);
		} finally {
			await resumed.close();
		}
	});
	it("retains current-turn writes across compaction and continuation messages", () => {
		const session = SessionManager.inMemory(process.cwd());
		const turn = user(session, "current");
		tool(session, "before", "write", { resolvedPath: "/before" });
		session.appendCompaction("summary", undefined, turn, 100);
		session.appendMessage({
			role: "custom",
			customType: "continuation",
			content: "continue",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		tool(session, "after", "write", { resolvedPath: "/after" });
		expect(session.getToolLog(options).map(entry => entry.file)).toEqual(["/before", "/after"]);
	});
});
