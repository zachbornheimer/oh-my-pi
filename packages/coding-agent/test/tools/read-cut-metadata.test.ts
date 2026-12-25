import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

describe("read records the cuts that leave no truncation metadata", () => {
	let root: string;
	let tool: ReadTool;
	let uncappedColumns: ReadTool;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "read-cut-metadata-"));
		const getArtifactsDir = () => path.join(root, "artifacts");
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => path.join(root, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir,
			localProtocolOptions: { getArtifactsDir },
			settings: Settings.isolated({ "read.summarize.enabled": false, "edit.mode": "hashline" }),
		};
		tool = new ReadTool(session);
		uncappedColumns = new ReadTool({
			...session,
			settings: Settings.isolated({
				"read.summarize.enabled": false,
				"edit.mode": "hashline",
				"tools.outputMaxColumns": 0,
			}),
		});
		await Bun.write(path.join(root, "wide.txt"), `${"B".repeat(70 * 1024)}\nsecond\nthird\n`);
		await Bun.write(path.join(root, "small.txt"), "one\ntwo\n");
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("an oversized first line of a file too large to scan says what is missing", async () => {
		await Bun.write(path.join(root, "big.txt"), `${"B".repeat(70 * 1024)}\n${"tail\n".repeat(1_000_000)}`);
		const result = await tool.execute("call", { path: "big.txt:raw" });
		expect(result.details?.incomplete).toContain("not shown");
	});

	test("a wide requested line of a partly scanned file is marked, whether shown cut or omitted", async () => {
		await Bun.write(path.join(root, "omit.txt"), `short\n${"B".repeat(70 * 1024)}\n${"tail\n".repeat(1_000_000)}`);
		const capped = await tool.execute("call", { path: "omit.txt:2-2" });
		expect(capped.details?.meta?.limits?.columnTruncated?.lines).toEqual({ first: 2, last: 2 });
		const omitted = await uncappedColumns.execute("call", { path: "omit.txt:2-2" });
		expect(omitted.details?.incomplete).toContain("requested line");
	});

	test("a partial first line counts the lines after it", async () => {
		const result = await tool.execute("call", { path: "wide.txt:raw" });
		expect(result.details?.meta?.truncation?.partialLine).toBe(true);
		expect(result.details?.laterBytes).toBe("\nsecond\nthird".length);
	});

	test("a raw multi-range read stopped by the budget is marked and never empty", async () => {
		const result = await tool.execute("call", { path: "wide.txt:raw:1-1,3-3" });
		expect(result.details?.incomplete).toContain("not shown");
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(text).toContain("third");

		await Bun.write(path.join(root, "two-wide.txt"), `${"B".repeat(70 * 1024)}\nsecond\n${"C".repeat(70 * 1024)}\n`);
		const only = await tool.execute("call", { path: "two-wide.txt:raw:1-1,3-3" });
		expect(only.content.map(block => (block.type === "text" ? block.text : "")).join("")).toContain(
			"stopped before line 1",
		);
	});

	test("a path list carries each cut part's metadata and nothing for whole ones", async () => {
		const cut = await tool.execute("call", { path: "small.txt;wide.txt:raw:1-1,3-3" });
		expect(cut.details?.parts?.map(part => part.path)).toEqual(["wide.txt:raw:1-1,3-3"]);
		expect(cut.details?.parts?.[0]?.details.incomplete).toContain("not shown");
		const whole = await tool.execute("call", { path: "small.txt;small.txt:1-1" });
		expect(whole.details?.parts).toBeUndefined();
	});

	test("the table-list hard cap offers no limit to raise", async () => {
		const db = new Database(path.join(root, "many.db"));
		for (let i = 0; i < 501; i++) db.run(`CREATE TABLE t${i} (id INTEGER)`);
		db.close();
		const result = await tool.execute("call", { path: "many.db" });
		expect(result.details?.meta?.limits?.resultLimit).toEqual({ reached: 500 });
	});
});
