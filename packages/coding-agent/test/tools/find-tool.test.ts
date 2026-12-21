import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { FindTool, findHintVisible, isFindEnabled } from "../../src/tools/jfind";
import type { FindToolInput } from "../../src/tools/jfind/modes";
import { ToolError } from "../../src/tools/tool-errors";

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.map(entry => entry.text ?? "").join("\n");

function session(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	} as ToolSession;
}

describe("find execution on a real workspace", () => {
	let dir: string;
	let find: FindTool;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "jfind-characterize-"));
		await fs.mkdir(path.join(dir, "src"));
		await fs.mkdir(path.join(dir, "lib"));
		await fs.writeFile(path.join(dir, "src/Retry.ts"), "export const RetryBudget = 3;\n");
		await fs.writeFile(path.join(dir, "lib/Worker.ts"), "export const WorkerBudget = 4;\n");
		await fs.writeFile(path.join(dir, "notes.md"), "RetryBudget documentation\n");
		find = new FindTool(session(dir));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("runs content search without a judge and appends unused-input explanations after the hits", async () => {
		const result = await find.execute("literal", {
			pattern: "RetryBudget",
			query: "how retries work",
			path: "src",
			glob: "*.ts",
			hidden: true,
		});
		expect(result.details).toMatchObject({ mode: "content", matchCount: 1 });
		expect(text(result)).toContain("Retry.ts");
		expect(text(result)).toContain("RetryBudget = 3");
		expect(text(result)).not.toContain("notes.md");
		const last = result.content.at(-1);
		expect(last?.type).toBe("text");
		if (last?.type === "text") {
			expect(last.text).toContain("`query` was not used");
			expect(last.text).toContain("`hidden` does not apply to content mode");
		}
	});

	it("keeps content matching case-sensitive unless case is explicitly false", async () => {
		const miss = await find.execute("case-miss", { pattern: "retrybudget", path: "src" });
		expect(text(miss)).toContain("`case: false`");
		const hit = await find.execute("case-hit", { pattern: "retrybudget", path: "src", case: false });
		expect(hit.details).toMatchObject({ mode: "content", matchCount: 1 });
		expect(text(hit)).toContain("RetryBudget = 3");
	});

	it("searches root/glob cross-products and keeps excluded roots out of content results", async () => {
		const result = await find.execute("roots", {
			pattern: "Budget",
			path: "src;lib;!**/Worker.ts",
			glob: "*.ts",
		});
		expect(result.details).toMatchObject({ mode: "content", matchCount: 1 });
		expect(text(result)).toContain("Retry.ts");
		expect(text(result)).not.toContain("WorkerBudget = 4");
	});

	it("uses filename search for bare globs, directory paths, and the slash workspace alias", async () => {
		const names = await find.execute("names", { glob: "**/*.md" });
		expect(names.details).toMatchObject({ mode: "names" });
		expect(text(names)).toContain("notes.md");
		expect(text(names)).not.toContain("Retry.ts");
		const directory = await find.execute("directory", { path: "src" });
		expect(directory.details).toMatchObject({ mode: "names" });
		expect(text(directory)).toContain("Retry.ts");
		expect(text(directory)).not.toContain("Worker.ts");
		expect(text(await find.execute("slash", { path: "/" }))).toContain("notes.md");
	});

	it.each([
		{ path: "SRC/retry.TS" },
		{ path: "SRC/retry.TS", pattern: "Budget" },
		{ path: "SRC/retry.TS", query: "retry behavior" },
	] satisfies FindToolInput[])("rejects a case-only path before executing %j", async params => {
		await expect(find.execute("wrong-case", params)).rejects.toThrow(
			"Path not found with exact case: SRC/retry.TS. Did you mean `src/Retry.ts`? Names are case-sensitive.",
		);
	});

	it("suggests only the resolved prefix when a case mismatch precedes a missing descendant", async () => {
		await expect(find.execute("partial-case", { path: "SRC/missing/deeper.ts" })).rejects.toThrow(
			"Path not found with exact case: SRC/missing/deeper.ts. Did you mean `src`? Names are case-sensitive.",
		);
	});

	it("prefers an existing exact-case sibling rather than a different case-insensitive match", async () => {
		await fs.mkdir(path.join(dir, "Src"));
		await fs.writeFile(path.join(dir, "Src/Exact.ts"), "export const ExactBudget = 5;\n");
		const result = await find.execute("exact-case", { path: "Src", pattern: "ExactBudget" });
		expect(result.details).toMatchObject({ mode: "content", matchCount: 1 });
		expect(text(result)).toContain("ExactBudget = 5");
		expect(text(result)).not.toContain("RetryBudget = 3");
	});

	it("leaves a wholly missing descendant to the underlying tool's recovery message", async () => {
		await expect(find.execute("missing", { path: "src/missing/deeper.ts", pattern: "Budget" })).rejects.toThrow(
			/`src` exists and holds: .*Retry\.ts/,
		);
	});

	it("requires a judge registry for semantic search but not the literal modes", async () => {
		await expect(find.execute("semantic", { query: "retry behavior", path: "src" })).rejects.toThrow(
			"find has no model registry to resolve a judge from",
		);
		await expect(find.execute("empty", {})).rejects.toThrow("`find` needs a `query`, `pattern`, `glob` or `path`.");
	});

	it("approves session lookups independently of conflicting file scopes", () => {
		const params = { query: "retry", path: " SESSION://?since=today", glob: "*.ts", pattern: "Budget" };
		expect(find.approval(params)).toBe("read");
		expect(find.approvalCacheTargets(params)).toBeUndefined();
		// Names mode keys the folder, content mode its tree; both name the scoped directory, not the workspace.
		const scoped = `${path.join(dir, "src")}${path.sep}`;
		expect(find.approvalCacheTargets({ path: "src", glob: "*.ts" })).toEqual([scoped]);
		const contentTargets = find.approvalCacheTargets({ path: "src", pattern: "Budget", glob: "*.ts" }) ?? [];
		expect(contentTargets).toHaveLength(1);
		expect(contentTargets[0]?.endsWith(scoped)).toBe(true);
	});

	it("executes a session lookup with no distinctive terms without a database or judge", async () => {
		const result = await find.execute("session", {
			query: "  the session  ",
			path: "session://?since=2024-01-01&until=2024-01-02",
			pattern: "Budget",
			glob: "*.ts",
		});
		expect(result.details).toMatchObject({ mode: "sessions", query: "the session", hits: [] });
		expect(text(result)).toContain("The query had no distinctive words.");
		expect(text(result)).toContain("`pattern` does not apply to sessions mode");
		expect(text(result)).toContain("`glob` does not apply to sessions mode");
	});

	it("wraps session validation errors as ToolError and preserves an abort reason instead", async () => {
		const params = { query: "retry", path: "session://?since=not-a-date" };
		await expect(find.execute("bad-window", params)).rejects.toThrow(ToolError);
		await expect(find.execute("bad-window-message", params)).rejects.toThrow("Invalid session `since`");
		const reason = new Error("cancel lookup");
		await expect(find.execute("aborted-window", params, AbortSignal.abort(reason))).rejects.toBe(reason);
	});
});

describe("find availability and sibling hints", () => {
	it("enables auto and on without consulting a model registry, and disables off", () => {
		for (const enabled of ["auto", "on"] as const) {
			expect(isFindEnabled(session("/tmp", { settings: Settings.isolated({ "find.enabled": enabled }) }))).toBe(
				true,
			);
		}
		expect(isFindEnabled(session("/tmp", { settings: Settings.isolated({ "find.enabled": "off" }) }))).toBe(false);
	});

	it("uses the frozen hint first, then the live roster, then the enabled setting", () => {
		expect(findHintVisible(session("/tmp", { findHintVisible: false, isToolActive: () => true }))).toBe(false);
		expect(
			findHintVisible(
				session("/tmp", { findHintVisible: true, settings: Settings.isolated({ "find.enabled": "off" }) }),
			),
		).toBe(true);
		expect(findHintVisible(session("/tmp", { isToolActive: () => false }))).toBe(false);
		expect(findHintVisible(session("/tmp", { isToolActive: name => name === "find" }))).toBe(true);
		expect(findHintVisible(session("/tmp", { settings: Settings.isolated({ "find.enabled": "off" }) }))).toBe(false);
	});
});
