import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { Settings } from "../../config/settings";
import type { ToolSession } from "..";
import { approvalDirectoryKey } from "../approval-cache";
import { approvalTreeSearchKey } from "../approval-targets";
import { FindTool, isFindEnabled } from "./index";

function makeSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "tools.xdev": false }),
	};
}

function textContent(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

describe("FindTool public behavior", () => {
	let dir: string;
	let session: ToolSession;
	let find: FindTool;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "find-characterization-"));
		await fs.mkdir(path.join(dir, "src"));
		await fs.mkdir(path.join(dir, "docs"));
		await Bun.write(path.join(dir, "src", "retry.ts"), "export const Needle = 3;\n");
		await Bun.write(path.join(dir, "src", "notes.md"), "Needle is documented here\n");
		await Bun.write(path.join(dir, "docs", "guide.md"), "Needle elsewhere\n");
		await Bun.write(path.join(dir, "context.txt"), "before-marker\nTOKEN\nafter-marker\ngap\nTOKEN\nlast-marker\n");
		session = makeSession(dir);
		find = new FindTool(session);
	});

	afterEach(async () => {
		await removeWithRetries(dir);
	});

	describe("file search", () => {
		it("intersects exact content, path, and glob scopes without a judge", async () => {
			const result = await find.execute("content", { pattern: "Needle", path: "src", glob: "*.ts" });
			expect(result.details).toMatchObject({ mode: "content", matchCount: 1, fileCount: 1 });
			const output = textContent(result);
			expect(output).toContain("retry.ts");
			expect(output).toContain("export const Needle = 3;");
			expect(output).not.toContain("notes.md");
			expect(output).not.toContain("guide.md");
		});

		it("forwards false case sensitivity instead of dropping it", async () => {
			const miss = await find.execute("case-miss", { pattern: "needle", path: "src/retry.ts" });
			expect(textContent(miss)).toContain("Matches exist ignoring case");
			const hit = await find.execute("case-hit", { pattern: "needle", path: "src/retry.ts", case: false });
			expect(hit.details).toMatchObject({ mode: "content", matchCount: 1 });
			expect(textContent(hit)).toContain("export const Needle = 3;");
		});

		it("scopes name searches and directory listings without a judge", async () => {
			const scoped = await find.execute("names", { path: "src", glob: "*.ts" });
			expect(scoped.details).toMatchObject({ mode: "names", fileCount: 1 });
			const names = textContent(scoped);
			expect(names).toContain("retry.ts");
			expect(names).not.toContain("notes.md");
			const listing = await find.execute("directory", { path: "src" });
			expect(listing.details?.mode).toBe("names");
			const output = textContent(listing);
			expect(output).toContain("retry.ts");
			expect(output).toContain("notes.md");
			expect(output).not.toContain("guide.md");
		});

		it("reports name limits and truncation", async () => {
			const result = await find.execute("limited-names", { glob: "**/*.md", limit: 1 });
			expect(result.details).toMatchObject({ mode: "names", fileCount: 1, truncated: true });
		});

		it("honors construction-time content context and match caps", async () => {
			const scoped = new FindTool(session, { content: { context: 1, totalMatchLimit: 1 } });
			const result = await scoped.execute("limited-content", { pattern: "TOKEN", path: "context.txt" });
			expect(result.details).toMatchObject({ mode: "content", matchCount: 1, truncated: true });
			const output = textContent(result);
			expect(output).toContain("before-marker");
			expect(output).toContain("after-marker");
			expect(output).not.toContain("last-marker");
		});

		it("rejects mixed and inapplicable arguments before trying a judge or filesystem", async () => {
			await expect(find.execute("mixed", { query: "retry", pattern: "Needle", path: "missing" })).rejects.toThrow(
				/judged search that can miss/,
			);
			await expect(find.execute("unused", { pattern: "Needle", hidden: false })).rejects.toThrow(
				/`hidden` does not apply to content mode/,
			);
			await expect(find.execute("empty", {})).rejects.toThrow(/needs something to search for/);
		});

		it("validates a semantic scope before reporting its missing judge registry", async () => {
			await expect(find.execute("missing-root", { query: "retry", path: "missing" })).rejects.toThrow(
				"Path not found: missing",
			);
			await expect(find.execute("no-registry", { query: "retry", path: "src" })).rejects.toThrow(
				"find has no model registry to resolve a judge from",
			);
		});
	});

	describe("session search", () => {
		it("routes sessions ahead of file search, trims the query, and preserves an empty-result explanation", async () => {
			// Single-character terms take the real no-distinctive-words path without opening a database.
			const result = await find.execute("session", {
				path: "session://?since=2020-01-01&until=2020-01-02",
				query: " a ",
				grep_keywords: [],
			});
			expect(result.details).toMatchObject({
				mode: "sessions",
				query: "a",
				hits: [],
				note: "The query had no distinctive words.",
				window: {
					sinceMs: new Date(2020, 0, 1).getTime(),
					untilMs: new Date(2020, 0, 2).getTime(),
				},
			});
			const output = textContent(result);
			expect(output).toContain('No past session matched "a"');
			expect(output).toContain("The query had no distinctive words.");
			expect(output).not.toContain("--resume");
		});

		it("wraps session validation failures as ToolError but preserves an abort reason", async () => {
			const params = { path: "session://?since=not-a-date", query: "retry" };
			await expect(find.execute("invalid-session", params)).rejects.toBeInstanceOf(ToolError);
			await expect(find.execute("invalid-session-message", params)).rejects.toThrow(/Invalid session `since`/);
			const reason = new Error("caller cancelled session lookup");
			const controller = new AbortController();
			controller.abort(reason);
			await expect(find.execute("aborted-session", params, controller.signal)).rejects.toBe(reason);
		});
	});

	describe("approval", () => {
		it("keys exact and semantic approvals for their actual file scope, but never keys sessions", () => {
			const folder = approvalDirectoryKey(path.join(dir, "src"));
			expect(find.approvalCacheTargets({ path: "src", glob: "*.ts" })).toEqual([folder]);
			expect(find.approvalCacheTargets({ path: "src", pattern: "Needle", glob: "*.ts" })).toEqual([
				approvalTreeSearchKey(folder),
			]);
			expect(find.approvalCacheTargets({ path: "src", query: "retry" })).toEqual([approvalTreeSearchKey(folder)]);
			expect(find.approvalCacheTargets({ path: "session://", query: "retry", pattern: "x" })).toBeUndefined();
			expect(find.approval({ path: "session://", glob: "*" })).toBe("read");
			expect(find.approval({ path: "src", glob: "*.ts" })).toBe("read");
		});
	});
});

describe("find availability", () => {
	it.each([
		["auto", false],
		["on", true],
		["off", false],
	] as const)("treats %s as %s without a model registry", (mode, enabled) => {
		const session = makeSession(os.tmpdir());
		session.settings = Settings.isolated({ "find.enabled": mode });
		expect(isFindEnabled(session)).toBe(enabled);
	});
});
