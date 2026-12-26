import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText as getText, toolSession } from "../helpers/ucodingagen7";

function createTestSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return toolSession(cwd, {
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "astGrep.enabled": true, "astEdit.enabled": true, "tools.commands": false }),
		...overrides,
	});
}

describe("tool path root alias", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tool-root-alias-"));
		await Bun.write(path.join(tempDir, "search.txt"), "root-alias-needle\n");
		await Bun.write(
			path.join(tempDir, "sample.ts"),
			"const rootAliasSymbol = 1;\nlegacyWrap(rootAliasSymbol, anotherValue);\n",
		);
	});

	afterEach(async () => {
		await removeWithRetries(tempDir);
	});

	it("resolves a bare slash to the session cwd", () => {
		expect(resolveToCwd("/", tempDir)).toBe(tempDir);
		expect(resolveToCwd("///", tempDir)).toBe(tempDir);
	});

	it.skipIf(process.platform === "win32")(
		"preserves an absolute path verbatim so the kernel resolves `..` across a symlink (#11587)",
		async () => {
			// `link -> other/dir`; the kernel resolves `base/link/../target.txt` to
			// `other/target.txt`, but a lexical path.resolve would collapse it to the
			// nonexistent `base/target.txt`. resolveToCwd must not canonicalize here.
			await fs.mkdir(path.join(tempDir, "other", "dir"), { recursive: true });
			await fs.mkdir(path.join(tempDir, "base"), { recursive: true });
			await Bun.write(path.join(tempDir, "other", "target.txt"), "kernel-correct\n");
			await Bun.write(path.join(tempDir, "base", "target.txt"), "lexical-wrong\n");
			await fs.symlink(path.join(tempDir, "other", "dir"), path.join(tempDir, "base", "link"));

			const input = `${path.join(tempDir, "base", "link")}${path.sep}..${path.sep}target.txt`;
			const resolved = resolveToCwd(input, tempDir);
			expect(resolved).toBe(input);
			expect(await Bun.file(resolved).text()).toBe("kernel-correct\n");
		},
	);

	it.each(["local:/", "local://", "@local:/", "@local://"])("rejects %s as a filesystem path", prefix => {
		expect(() => resolveToCwd(`${prefix}PLAN.md`, tempDir)).toThrow("internal scheme");
	});

	it.each([
		["find", { pattern: "root-alias-needle", path: "/" }, ["search.txt"]],
		["read", { path: "/" }, ["search.txt", "sample.ts"]],
		["find", { path: "/" }, ["search.txt", "sample.ts"]],
		["ast_grep", { pat: "rootAliasSymbol", path: "/**/*.ts" }, ["sample.ts"]],
	] as const)("%s uses the session cwd for a slash-rooted path", async (name, args, files) => {
		const tools = await createTools(createTestSession(tempDir));
<<<<<<< HEAD
		const tool = tools.find(entry => entry.name === name);
		if (!tool) throw new Error(`Missing ${name} tool`);
		const result = await tool.execute("root-alias", args);
		const text = getText(result);
		for (const file of files) expect(text).toContain(file);
		if (name !== "read") expect(result.details).toMatchObject({ scopePath: "." });
=======
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing search tool");

		const result = await tool.execute("search-root-alias", {
			pattern: "root-alias-needle",
			path: "/",
		});
		const details = result.details as { scopePath?: string } | undefined;

		expect(getText(result)).toContain("search.txt");
		expect(details?.scopePath).toBe(".");
	});

	it("reads cwd when path is slash", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "read");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing read tool");

		const result = await tool.execute("read-root-alias", {
			path: "/",
		});
		const text = getText(result);
		expect(text).toContain("search.txt");
		expect(text).toContain("sample.ts");
	});

	it("finds from cwd when pattern is slash", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing find tool");

		const result = await tool.execute("find-root-alias", {
			path: "/",
		});
		const details = result.details as { scopePath?: string } | undefined;
		const text = getText(result);

		expect(details?.scopePath).toBe(".");
		expect(text).toContain("search.txt");
		expect(text).toContain("sample.ts");
	});

	it("ast_grep searches cwd when path is slash", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "ast_grep");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing ast_grep tool");

		const result = await tool.execute("ast-grep-root-alias", {
			pat: "rootAliasSymbol",
			path: "/**/*.ts",
		});
		const details = result.details as { scopePath?: string } | undefined;

		expect(getText(result)).toContain("sample.ts");
		expect(details?.scopePath).toBe(".");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("ast_edit rewrites within cwd when path is slash", async () => {
		const queue = new ToolChoiceQueue();
		const tools = await createTools(
			createTestSession(tempDir, {
				getToolChoiceQueue: () => queue,
				buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
				steer: () => {},
			}),
		);
		const tool = tools.find(entry => entry.name === "ast_edit");
		if (!tool) throw new Error("Missing ast_edit tool");

		const preview = await tool.execute("ast-edit-root-alias", {
			ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
			paths: ["/**/*.ts"],
		});
		const details = preview.details as { scopePath?: string; totalReplacements?: number } | undefined;

		expect(getText(preview)).toContain("sample.ts");
		expect(details?.scopePath).toBe(".");
		expect(details?.totalReplacements).toBe(1);

		const invoker = queue.peekPendingInvoker();
		if (!invoker) throw new Error("Expected an apply choice");
		await invoker({ action: "apply", reason: "apply root alias rewrite" });

		expect(await Bun.file(path.join(tempDir, "sample.ts")).text()).toContain(
			"modernWrap(rootAliasSymbol, anotherValue)",
		);
	});
});
