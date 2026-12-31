import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LinterClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resultText } from "../helpers/Ucodingagen27";

const formatter: ServerConfig = {
	command: "test-formatter",
	fileTypes: ["ts"],
	rootMarkers: [],
	createClient: () =>
		({
			format: async (_filePath, content) => content.replaceAll("=1", " = 1;"),
			lint: async () => [],
		}) satisfies LinterClient,
};

const sha256 = (content: string) => new Bun.CryptoHasher("sha256").update(content).digest("hex");

describe("write exact mode under lsp.formatOnWrite", () => {
	let tmp: TempDir;

	beforeEach(() => {
		tmp = TempDir.createSync("omp-write-exact-");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["formatter", formatter]]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tmp.removeSync();
	});

	function createTool(overrides: Partial<ToolSession> = {}): WriteTool {
		return new WriteTool({
			cwd: tmp.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": true, "lsp.diagnosticsOnWrite": false }),
			enableLsp: true,
			...overrides,
		});
	}

	const file = (name: string) => path.join(tmp.path(), name);
	const disk = async (name: string) => Buffer.from(await Bun.file(file(name)).bytes()).toString("utf8");

	/** Runs the writes as the tool calls of one assistant message, which share one LSP batch. */
	async function writeBatch(tool: WriteTool, calls: { name: string; content: string; exact?: boolean }[]) {
		const toolCalls = calls.map(call => ({ id: call.name, name: "write" }));
		const batchId = `exact-${crypto.randomUUID()}`;
		const results: string[] = [];
		for (const [index, { name, content, exact }] of calls.entries()) {
			const toolCall: ToolCallContext = { batchId, index, total: calls.length, toolCalls };
			const params = { path: file(name), content, exact };
			const context = { toolCall } as AgentToolContext;
			results.push(resultText(await tool.execute(name, params, undefined, undefined, context)));
		}
		return results;
	}

	it("lands the supplied bytes and reports their digest, while a default write still formats", async () => {
		const tool = createTool();
		const content = "const a=1\n";

		const exact = await tool.execute("exact", { path: file("exact.ts"), content, exact: true });
		expect(await disk("exact.ts")).toBe(content);
		expect(resultText(exact)).toContain("Successfully wrote 10 bytes to exact.ts");
		expect(resultText(exact)).toContain(`sha256: ${sha256(content)}`);
		expect(exact.details?.sha256).toBe(sha256(content));
		expect(resultText(exact)).not.toMatch(/reformatted/);

		const formatted = await tool.execute("default", { path: file("default.ts"), content });
		expect(await disk("default.ts")).toBe("const a = 1;\n");
		expect(resultText(formatted)).toContain("Successfully wrote 13 bytes to default.ts");
		expect(resultText(formatted)).toContain(`sha256: ${sha256("const a = 1;\n")}`);
		expect(resultText(formatted)).toMatch(/reformatted on write/);
	});

	it("keeps the supplied line endings and hashline-looking rows over an existing CRLF file", async () => {
		await Bun.write(file("keep.ts"), "\uFEFFold\r\n");
		const content = "[keep.ts#1A2B]\n1:const a=1\n2:const b=1\n";

		await createTool().execute("exact", { path: file("keep.ts"), content, exact: true });

		expect(await disk("keep.ts")).toBe(content);
	});

	it("is not reformatted by the batch flush of a later default write", async () => {
		const [first] = await writeBatch(createTool(), [
			{ name: "a.ts", content: "const a=1\n", exact: true },
			{ name: "b.ts", content: "const b=1\n" },
		]);

		expect(await disk("a.ts")).toBe("const a=1\n");
		expect(await disk("b.ts")).toBe("const b = 1;\n");
		expect(first).toContain(`sha256: ${sha256("const a=1\n")}`);
		expect(first).not.toMatch(/may not be final/);
	});

	it("stays unformatted as the flushing call, which names the earlier file the flush reformatted", async () => {
		const [first, last] = await writeBatch(createTool(), [
			{ name: "a.ts", content: "const a=1\n" },
			{ name: "b.ts", content: "const b=1\n", exact: true },
		]);

		expect(await disk("a.ts")).toBe("const a = 1;\n");
		expect(await disk("b.ts")).toBe("const b=1\n");
		expect(first).toMatch(/may not be final/);
		expect(last).toContain(`reformatted a.ts (13 bytes, sha256: ${sha256("const a = 1;\n")})`);
		expect(last).toContain(`sha256: ${sha256("const b=1\n")}`);
	});

	it("fails when something rewrites the file before the call returns", async () => {
		const rewriter: ServerConfig = {
			...formatter,
			createClient: () =>
				({
					format: async (_filePath, content) => content,
					lint: async filePath => {
						await Bun.write(filePath, "rewritten\n");
						return [];
					},
				}) satisfies LinterClient,
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["rewriter", rewriter]]);
		const tool = createTool({
			settings: Settings.isolated({ "lsp.formatOnWrite": true, "lsp.diagnosticsOnWrite": true }),
		});

		await expect(
			tool.execute("exact", { path: file("raced.ts"), content: "const a=1\n", exact: true }),
		).rejects.toThrow(`did not hold: the file now has 10 bytes (sha256: ${sha256("rewritten\n")})`);
	});
	it("writes to disk instead of through an editor bridge that reformats on save", async () => {
		const tool = createTool({
			getClientBridge: () => ({
				capabilities: { writeTextFile: true },
				writeTextFile: async ({ path: target, content }: { path: string; content: string }) => {
					await Bun.write(target, content.replaceAll("=1", " = 1;"));
				},
			}),
		});

		await tool.execute("exact", { path: file("bridged.ts"), content: "const a=1\n", exact: true });

		expect(await disk("bridged.ts")).toBe("const a=1\n");
	});
});
