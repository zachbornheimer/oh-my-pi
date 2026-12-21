import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolCallText } from "../helpers/tool-text";
import { renderTreeSelector } from "../helpers/tree-selector";

const restoreTheme = currentTheme();
const tempDirs: string[] = [];
let tempDir: string;

function createTestSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"edit.mode": "hashline",
			"astGrep.enabled": true,
			"astEdit.enabled": true,
			"tools.commands": false,
		}),
		...overrides,
	};
}

interface RunResult {
	text: string;
	details: Record<string, unknown>;
}

/** Runs builtin tool `name` once in `cwd` (the shared fixture by default). */
async function run(
	name: string,
	args: Record<string, unknown>,
	cwd = tempDir,
	overrides: Partial<ToolSession> = {},
): Promise<RunResult> {
	const [tool] = await createTools(createTestSession(cwd, overrides), [name]);
	if (tool?.name !== name) throw new Error(`Missing ${name} tool`);
	const result = await tool.execute(name, args);
	const text = result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
	return { text, details: (result.details ?? {}) as Record<string, unknown> };
}

async function freshDir(files: Record<string, string> = {}): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
	tempDirs.push(dir);
	for (const name in files) await Bun.write(path.join(dir, name), files[name]!);
	return dir;
}

const TARGETS = ["apps", "packages", "phases", "other"] as const;

async function createSearchFixture(): Promise<string> {
	const files: Record<string, string> = { "folder with spaces/note.txt": "space-needle\n" };
	for (const target of TARGETS) {
		files[`${target}/grep.txt`] = `shared-needle ${target}\n`;
		files[`${target}/ast.ts`] = `const providerOptions = {};\nlegacyWrap(${target}Value, ${target}Arg);\n`;
	}
	return freshDir(files);
}

const sectionOf = (dir: string, file: string) =>
	new RegExp(`^# ${dir}\\/\\n## ${file.replace(".", "\\.")}#[0-9A-F]{4}`, "m");

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	tempDir = await createSearchFixture();
});

afterAll(async () => {
	setCurrentTheme(restoreTheme);
	await Promise.all(tempDirs.map(dir => removeWithRetries(dir)));
	resetSettingsForTest();
});

const THREE = ["apps", "packages", "phases"];
const TWO = ["apps", "packages"];

interface ScopeCase {
	path: string;
	dirs: string[];
	scopePath: string;
	files?: string[];
}

describe("tool path arrays", () => {
	it("grep and ast_grep refuse a scope that names the filesystem root", async () => {
		const { root } = path.parse(tempDir);
		for (const [name, args] of [
			["find", { pattern: "shared-needle", path: `${root}usr/..` }],
			["find", { pattern: "shared-needle", path: `apps/; ${root}usr/..` }],
			["ast_grep", { pat: "legacyWrap($A, $B)", path: path.relative(tempDir, root) }],
		] as const) {
			await expect(run(name, args)).rejects.toThrow("Refusing to search the filesystem root");
		}
	});

	it("search finds a named NUL-containing file and sanitizes matches and context", async () => {
		await Bun.write(path.join(tempDir, "nul-named.md"), "before\0\x07\nneedle\0\x1b[31m red\x1b[0m\nafter\0\n");
<<<<<<< HEAD
		const { text, details } = await run("find", { pattern: "needle", path: "nul-named.md" }, tempDir, {
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
		});
		expect(details.matchCount).toBe(1);
=======
		const tools = await createTools(
			createTestSession(tempDir, {
				settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
			}),
		);
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-nul-named", { pattern: "needle", path: "nul-named.md" });
		const text = getText(result);
		const details = result.details as { matchCount?: number; displayContent?: string } | undefined;
		expect(details?.matchCount).toBe(1);
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
		expect(text).toContain("needle red");
		expect(text).toContain("before");
		expect(text).toContain("after");
		expect(text).not.toMatch(/[\0\x07\x1b]/);
		expect(details.displayContent).not.toMatch(/[\0\x07\x1b]/);
	});

	it("search names skipped binaries that match, alone and beside a named NUL file", async () => {
		await Bun.write(path.join(tempDir, "nul-directory", "f.md"), "needle\n\0\n");
		await Bun.write(path.join(tempDir, "nul-directory", "image.png"), "\x89PNG\0\0 no hit");
<<<<<<< HEAD
		await Bun.write(path.join(tempDir, "nul-named-peer.md"), "needle named\0\n");
=======
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f

		const alone = await run("find", { pattern: "needle", path: "nul-directory/" });
		expect(alone.details.binaryMatches).toEqual(["nul-directory/f.md"]);
		expect(alone.text).toBe(
			"No matches in text files\nBinary files also match (name one as `path` to search it as text): nul-directory/f.md",
		);

		const mixed = await run("find", { pattern: "needle", path: "nul-directory/;nul-named-peer.md" });
		expect(mixed.details.matchCount).toBe(1);
		expect(mixed.details.binaryMatches).toEqual(["nul-directory/f.md"]);
		expect(mixed.text).toContain("needle named");
		expect(mixed.text).not.toContain("\0");
	});

<<<<<<< HEAD
	it.each<ScopeCase>([
		{ path: "apps/; packages/; phases/", dirs: THREE, scopePath: "apps/, packages/, phases/" },
		{ path: JSON.stringify(["apps/", "packages/", "phases/"]), dirs: THREE, scopePath: "apps/, packages/, phases/" },
		{ path: "apps; packages; phases", dirs: THREE, scopePath: "apps, packages, phases" },
		{ path: "apps/grep.txt, packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: "apps/grep.txt;packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: "apps/grep.txt packages/grep.txt", dirs: TWO, scopePath: "apps/grep.txt, packages/grep.txt" },
		{ path: '"packages/"', dirs: ["packages"], scopePath: "packages" },
	])("grep scopes `$path` to its entries", async ({ path: scope, dirs, scopePath }) => {
		const { text, details } = await run("find", { pattern: "shared-needle", path: scope });
		for (const dir of dirs) expect(text).toMatch(sectionOf(dir, "grep.txt"));
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(dir);
		expect(details.fileCount).toBe(dirs.length);
		expect(details.scopePath).toBe(scopePath);
	});

	it("grep formats absolute in-cwd paths relative to cwd", async () => {
		const { text, details } = await run("find", { pattern: "shared-needle", path: path.join(tempDir, "apps") });
		expect(text).toMatch(sectionOf("apps", "grep.txt"));
		expect(text).not.toContain(tempDir);
		expect(details.fileCount).toBe(1);
		expect(details.scopePath).toBe("apps");
	});

	it("grep keeps comma-delimited surviving entries when peers are missing", async () => {
		const { text, details } = await run("find", { pattern: "shared-needle", path: "missing.txt, packages/grep.txt" });
		expect(text).toMatch(/^\[packages\/grep\.txt#[0-9A-F]{4}\]/m);
		expect(text).toContain("Skipped missing paths: missing.txt");
		expect(text).not.toContain("apps");
		expect(details.fileCount).toBe(1);
		expect(details.missingPaths).toEqual(["missing.txt"]);
	});
=======
	it("search preserves named NUL matches and binary matches across mixed scopes", async () => {
		await Bun.write(path.join(tempDir, "nul-mixed", "discovered", "f.md"), "needle\n\0\n");
		await Bun.write(path.join(tempDir, "nul-mixed", "named.md"), "needle named\0\n");
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-nul-mixed", {
			pattern: "needle",
			path: "nul-mixed/discovered/;nul-mixed/named.md",
		});
		const details = result.details as { matchCount?: number; binaryMatches?: string[] } | undefined;
		expect(details?.matchCount).toBe(1);
		expect(details?.binaryMatches).toEqual(["nul-mixed/discovered/f.md"]);
		expect(getText(result)).toContain("needle named");
		expect(getText(result)).not.toContain("\0");
	});

	it("search accepts a semicolon-delimited path list", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-path-array", {
			pattern: "shared-needle",
			path: "apps/; packages/; phases/",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toMatch(/^# apps\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# packages\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# phases\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toContain("shared-needle");
		expect(text).not.toContain("# other");
		expect(details?.fileCount).toBe(3);
		expect(details?.scopePath).toBe("apps/, packages/, phases/");
	});

	it("search recurses into directories matched by a path glob", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f

	it("grep recurses into directories matched by a path glob", async () => {
		const braced = (await run("find", { pattern: "shared-needle", path: `${tempDir}/{apps,phases}` })).text;
		expect(braced).toContain("shared-needle apps");
		expect(braced).toContain("shared-needle phases");
		expect(braced).not.toContain("shared-needle packages");
		expect(braced).not.toContain("shared-needle other");

		const wildcard = (await run("find", { pattern: "shared-needle", path: "ph?ses" })).text;
		expect(wildcard).toContain("shared-needle phases");
		expect(wildcard).not.toContain("shared-needle apps");
	});

<<<<<<< HEAD
	it("records hashline snapshots for matched files", async () => {
		const session = createTestSession(tempDir);
		const [tool] = await createTools(session, ["find"]);
		const result = await tool!.execute("find", { pattern: "shared-needle", path: "apps/" });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		const tag = /^# apps\/\n## grep\.txt#([0-9A-F]{4})/m.exec(text)?.[1];
		if (!tag) throw new Error("Missing search snapshot tag");
		expect(getEditStore(session).byHashText(path.join(tempDir, "apps", "grep.txt"), tag)).toBe(
			"shared-needle apps\n",
		);
	});

	it("grep accepts a single string path with spaces through tool validation", async () => {
		const [tool] = await createTools(createTestSession(tempDir), ["find"]);
		const args = validateToolArguments(tool!, {
			type: "toolCall",
			id: "search-single-string-path",
			name: "find",
			arguments: { pattern: "space-needle", path: "folder with spaces/" },
		});
		const { text, details } = await run("find", args);
		expect(text).toContain("note.txt");
		expect(details.fileCount).toBe(1);
		expect(details.scopePath).toBe("folder with spaces");
	});
=======
	it("search accepts JSON-array string paths in direct execute", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-json-array-string-paths", {
			pattern: "shared-needle",
			path: JSON.stringify(["apps/", "packages/", "phases/"]),
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toMatch(/^# apps\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# packages\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# phases\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).not.toContain("# other");
		expect(details?.fileCount).toBe(3);
		expect(details?.scopePath).toBe("apps/, packages/, phases/");
	});

	it("search expands delimited path entries", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f

	it("grep resolves bracketed literal paths (Next.js routes) when they exist", async () => {
		// `[id]` is glob char-class syntax but here a literal directory name, which takes precedence.
		const dir = await freshDir({ "apps/[id]/page.tsx": "bracket-needle\n" });
		for (const scope of ["apps/[id]/page.tsx", "apps/[id]"]) {
			expect((await run("find", { pattern: "bracket-needle", path: scope }, dir)).text).toContain("bracket-needle");
		}
	});

<<<<<<< HEAD
	it("grep keeps explicit files exact", async () => {
		const dir = await freshDir({
			"alpha.txt": "exact-needle alpha\n",
			"beta.txt": "exact-needle beta\n",
			"nested/alpha.txt": "exact-needle nested alpha\n",
			"nested/beta.txt": "exact-needle nested beta\n",
=======
	it("search keeps comma-delimited surviving entries when peers are missing", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-delimited-missing", {
			pattern: "shared-needle",
			path: "missing.txt, packages/grep.txt",
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
		});
		const { text, details } = await run("find", { pattern: "exact-needle", path: "alpha.txt; beta.txt" }, dir);
		expect(text).toMatch(/^# alpha\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# beta\.txt#[0-9A-F]{4}/m);
		expect(text).toContain("exact-needle alpha");
		expect(text).toContain("exact-needle beta");
		expect(text).not.toContain("nested");
		expect(details.fileCount).toBe(2);
		expect(details.scopePath).toBe("alpha.txt, beta.txt");
	});

<<<<<<< HEAD
	it("grep keeps directory-prefixed globs out of subdirectories", async () => {
		const dir = await freshDir({
			"root.go": "depth-needle root\n",
			"internal/awsapi/client.go": "depth-needle awsapi-root\n",
			"internal/awsapi/svc/nested.go": "depth-needle awsapi-nested\n",
			"internal/crypto_util.go": "depth-needle crypto-root\n",
			"internal/services/kms/crypto_kms.go": "depth-needle kms\n",
			"internal/roles.go": "depth-needle roles\n",
=======
	it("records hashline snapshots for matched files", async () => {
		const session = createTestSession(tempDir);
		const tools = await createTools(session);
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-records-snapshot", {
			pattern: "shared-needle",
			path: "apps/",
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
		});
		const cases: Array<[scope: string, has: string[], lacks: string[]]> = [
			["internal/awsapi/*.go", ["awsapi-root"], ["awsapi-nested"]],
			["internal/crypto*; internal/roles.go", ["crypto-root", "roles"], ["kms"]],
			// An explicit `**` under a directory prefix still recurses.
			["internal/awsapi/**/*.go", ["awsapi-root", "awsapi-nested"], []],
			// A bare glob with no directory prefix still matches at any depth, also beside a file or directory.
			["*.go", ["awsapi-nested", "kms"], []],
			["*.go; ./root.go", ["awsapi-nested"], []],
			["*.go; internal/awsapi", ["kms", "awsapi-nested"], []],
			["./*.go", ["depth-needle root"], ["awsapi-root"]],
			[path.join(dir, "*.go"), ["depth-needle root"], ["awsapi-root"]],
		];
		for (const [scope, has, lacks] of cases) {
			const { text } = await run("find", { pattern: "depth-needle", path: scope }, dir);
			for (const part of has) expect(text).toContain(part);
			for (const part of lacks) expect(text).not.toContain(part);
		}
	});

<<<<<<< HEAD
	it("grep renders only file headings that have child lines", async () => {
		const lines = (await run("find", { pattern: "shared-needle", path: "apps/; packages/; phases/" })).text.split(
			"\n",
		);
		for (let index = 0; index < lines.length; index += 1) {
			if (!lines[index].startsWith("#")) continue;
			const nextIndex = lines.findIndex((line, candidate) => candidate > index && line.trim().length > 0);
			expect(nextIndex, `heading ${lines[index]} should have rendered children`).toBeGreaterThan(index);
			if (lines[index].startsWith("##") || !lines[nextIndex].startsWith("##")) {
				expect(lines[nextIndex].startsWith("#")).toBe(false);
			}
		}
	});

	it("grep explains match and context gutters", async () => {
		const dir = await freshDir({ "context.txt": "#if FLAG\nneedle\n#endif\n" });
		const { text } = await run("find", { pattern: "needle", path: "context.txt" }, dir, {
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
		});
		expect(text).toMatch(/ 1[|:]#if FLAG/);
		expect(text).toMatch(/\*2[|:]needle/);
		expect(text).toMatch(/ 3[|:]#endif/);
	});

	it("grep call card and tree selector show a single-string legacy `paths` scope", () => {
		// Hub chats and rebuilt transcripts replay calls with the pre-`path` `paths` arg as one string.
		const args = { pattern: "space-needle", paths: "folder with spaces/" };
		expect(toolCallText(new ToolCall({ id: "search-call-1", name: "grep", args }))).toContain("folder with spaces/");

		let nextId = 0;
		const node = (message: unknown, parent: SessionTreeNode | null): SessionTreeNode => {
			const created: SessionTreeNode = {
				entry: {
					type: "message",
					id: `entry-${nextId++}`,
					parentId: parent?.entry.id ?? null,
					timestamp: new Date().toISOString(),
					message: message as AgentMessage,
				},
				children: [],
			};
			parent?.children.push(created);
			return created;
		};
		const root = node({ role: "user", content: "grep", timestamp: 1 }, null);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const assistant = node(
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "search-call-1", name: "grep", arguments: args }],
=======
	it("search accepts a single string path through tool validation", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "search-single-string-path",
			name: tool.name,
			arguments: {
				pattern: "space-needle",
				path: "folder with spaces/",
			},
		});
		const result = await tool.execute("search-single-string-path", args);
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toContain("note.txt");
		expect(details?.fileCount).toBe(1);
		expect(details?.scopePath).toBe("folder with spaces");
	});
	it("search resolves bracketed literal paths (Next.js routes) when they exist", async () => {
		// Create `apps/[id]/page.tsx` — `[id]` is glob char-class syntax but here it
		// is a literal directory name. The literal path must take precedence over
		// the glob interpretation, otherwise the lookup returns no matches.
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
		await fs.mkdir(path.join(tmp, "apps", "[id]"), { recursive: true });
		await Bun.write(path.join(tmp, "apps", "[id]", "page.tsx"), "bracket-needle\n");

		const tools = await createTools(createTestSession(tmp));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const single = await tool.execute("search-bracket-literal-single", {
			pattern: "bracket-needle",
			path: "apps/[id]/page.tsx",
		});
		expect(getText(single)).toContain("bracket-needle");

		const dir = await tool.execute("search-bracket-literal-dir", {
			pattern: "bracket-needle",
			path: "apps/[id]",
		});
		expect(getText(dir)).toContain("bracket-needle");
		await removeWithRetries(tmp);
	});

	it("agent hub chat renders a single-string grep path summary", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
		const sessionFile = await makeJsonlSessionFile(tmp, [
			{ type: "session", version: 3, id: "search-overlay-session", timestamp: new Date().toISOString() },
			{
				type: "message",
				id: "msg-user-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "grep", timestamp: 1 },
			},
			{
				type: "message",
				id: "msg-assistant-1",
				parentId: "msg-user-1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "search-call-1",
							name: "find",
							arguments: { pattern: "space-needle", paths: "folder with spaces/" },
						},
					],
					api: "test",
					provider: "test",
					model: "test",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 2,
				},
			},
		]);
		const observers = makeSubagentRegistry([
			{
				id: "search-overlay-session",
				kind: "subagent",
				label: "Search Overlay",
				status: "active",
				sessionFile,
				lastUpdate: Date.now(),
			},
		]);
		const agents = new AgentRegistry();
		agents.register({
			id: "search-overlay-session",
			displayName: "search-overlay-session",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "parked",
		});

		const viewer = new AgentTranscriptViewer({
			transcript: agentTranscriptSource,
			agentId: "search-overlay-session",
			registry: agents,
			observers,
			ui: { requestRender: () => {}, requestComponentRender: () => {} } as never,
			cwd: tmp,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			requestRender: () => {},
			onClose: () => {},
			onHubClose: () => {},
		});
		const rendered = Bun.stripANSI(viewer.render(120).join("\n"));
		viewer.dispose();

		// The hub chat now renders through contentSearchRenderer.renderCall; the
		// single-string `paths` arg shows up as the "in <paths>" scope of the
		// header subject on the pending call line (a completed result merges the call line away).
		expect(rendered).toContain("in folder with spaces/");
		await removeWithRetries(tmp);
	});

	it("tree selector renders a single-string grep path summary", () => {
		const root = makeMessageNode({ role: "user", content: "grep", timestamp: 1 });
		const assistant = makeMessageNode(
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "search-call-1",
						name: "find",
						arguments: { pattern: "space-needle", paths: "folder with spaces/" },
					},
				],
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
				api: "test",
				provider: "test",
				model: "test",
				usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
				timestamp: 2,
				stopReason: "stop",
			},
			root,
		);
		const result = node(
			{
				role: "toolResult",
				toolCallId: "search-call-1",
				toolName: "find",
				content: [{ type: "text", text: "note.txt" }],
				isError: false,
				timestamp: 3,
			},
			assistant,
		);
		const rendered = renderTreeSelector({ roots: [root], currentLeafId: result.entry.id }, { rows: 60 });
		expect(rendered).toContain("[grep: /space-needle/ in folder with spaces/]");
		expect(rendered).not.toContain("[grep: /space-needle/ in .]");
	});

<<<<<<< HEAD
=======
	it("search accepts quoted directory paths", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("search-quoted-path", {
			pattern: "shared-needle",
			path: '"packages/"',
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toContain("grep.txt");
		expect(text).not.toContain("other");
		expect(details?.fileCount).toBe(1);
		expect(details?.scopePath).toBe("packages");
	});

	it("search formats absolute in-cwd paths relative to cwd", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const absoluteAppsPath = path.join(tempDir, "apps");
		const result = await tool.execute("search-absolute-in-cwd", {
			pattern: "shared-needle",
			path: absoluteAppsPath,
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toMatch(/^# apps\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toContain("shared-needle");
		expect(text).not.toContain(tempDir);
		expect(details?.fileCount).toBe(1);
		expect(details?.scopePath).toBe("apps");
	});

>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
	it("write reports absolute in-cwd targets relative to cwd", async () => {
		const dir = await freshDir();
		const target = path.join(dir, "written.txt");
		const { text } = await run("write", { path: target, content: "written\n" }, dir);
		expect(text).toContain("Successfully wrote 8 bytes to written.txt");
		expect(text).not.toContain(dir);
		expect(await Bun.file(target).text()).toBe("written\n");
	});

	const links = (...files: string[]) => files.map(file => path.join(tempDir, file, "grep.txt"));

	it("read expands comma-delimited paths, linking each grouped row (#11732)", async () => {
		const { text, details } = await run("read", { path: "apps/grep.txt, packages/grep.txt" });
		const note = "Note: interpreted as 2 paths: apps/grep.txt, packages/grep.txt";
		expect(text).toContain(note);
		expect(text).toContain("shared-needle apps");
		expect(text).toContain("shared-needle packages");
		expect(details.notes).toEqual([note]);
		expect(details.displayReadTargetLinks).toEqual(links("apps", "packages"));
	});

	it("flattens nested mixed-delimiter read targets and links", async () => {
		const { text, details } = await run(
			"read",
			{ path: "apps/grep.txt, packages/grep.txt; phases/grep.txt" },
			tempDir,
			{ hasEditTool: false },
		);
		for (const dir of THREE) expect(text).toContain(`shared-needle ${dir}`);
		expect(details.displayReadTargets).toEqual(["apps/grep.txt", "packages/grep.txt", "phases/grep.txt"]);
		expect(details.displayReadTargetLinks).toEqual(links(...THREE));
	});

	it("read treats semicolon lists as explicit scope before fuzzy suffix recovery", async () => {
		await Bun.write(path.join(tempDir, "decoy", "apps", "grep.txt; packages", "grep.txt"), "fuzzy-decoy\n");
		try {
			const { text } = await run("read", { path: "apps/grep.txt; packages/grep.txt" });
			expect(text).toContain("Note: interpreted as 2 paths: apps/grep.txt, packages/grep.txt");
			expect(text).toContain("shared-needle apps");
			expect(text).toContain("shared-needle packages");
			expect(text).not.toContain("fuzzy-decoy");
		} finally {
			await removeWithRetries(path.join(tempDir, "decoy"));
		}
	});

	it("read keeps readable delimited paths when peers are missing", async () => {
		const { text, details } = await run("read", { path: "missing.txt, packages/grep.txt" });
		const note = "Note: interpreted as 2 paths: missing.txt, packages/grep.txt";
		const missing = "Could not read missing.txt: Path 'missing.txt' not found";
		expect(text).toContain(note);
		expect(text).toContain("shared-needle packages");
<<<<<<< HEAD
		expect(text).toContain(`[${missing}]`);
		expect(details.notes).toEqual([note, missing]);
		// An unreadable part gets a null link; the readable peer keeps its resolved fs path (#11732).
		expect(details.displayReadTargetLinks).toEqual([null, ...links("packages")]);
=======
		expect(text).toContain("[Could not read missing.txt: Path 'missing.txt' not found.");
		// The failure names what the nearest existing directory holds, so the next call needs no listing turn.
		expect(text).toContain("exists and holds:");
		expect(details?.notes?.[0]).toBe("Note: interpreted as 2 paths: missing.txt, packages/grep.txt");
		expect(details?.notes?.[1]).toStartWith("Could not read missing.txt: Path 'missing.txt' not found.");
		expect(details?.notes).toHaveLength(2);
		// Alignment contract: an unreadable part gets a null link, the readable peer keeps its resolved fs path (#11732).
		expect(details?.displayReadTargetLinks).toEqual([null, path.join(tempDir, "packages", "grep.txt")]);
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
	});

	it.each<ScopeCase>([
		{ path: '"packages/**/*.ts"', dirs: ["packages"], scopePath: "packages" },
		{
			path: "apps/**/*.ts; packages/**/*.ts; phases/**/*.ts",
			dirs: THREE,
			scopePath: "apps/**/*.ts, packages/**/*.ts, phases/**/*.ts",
		},
		{ path: "apps/**/*.ts, packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
		{ path: "apps/**/*.ts;packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
		{ path: "apps/**/*.ts packages/**/*.ts", dirs: TWO, scopePath: "apps/**/*.ts, packages/**/*.ts" },
	])("ast_grep scopes `$path` to its entries", async ({ path: scope, dirs, scopePath }) => {
		const { text, details } = await run("ast_grep", { pat: "providerOptions", path: scope });
		if (dirs.length > 1) for (const dir of dirs) expect(text).toMatch(sectionOf(dir, "ast.ts"));
		else expect(text).toContain("ast.ts");
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(`# ${dir}`);
		expect(text).not.toContain("other");
		expect(details.fileCount).toBe(dirs.length);
		expect(details.scopePath).toBe(scopePath);
	});

	it("ast_edit applies across an explicit path array", async () => {
		const dir = await createSearchFixture();
		const queue = new ToolChoiceQueue();
		const { text, details } = await run(
			"ast_edit",
			{
				ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
				paths: ["apps/**/*.ts", "packages/**/*.ts", "phases/**/*.ts"],
			},
			dir,
			{
				getToolChoiceQueue: () => queue,
				buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
				steer: () => {},
			},
		);
		for (const target of THREE) {
			expect(text).toMatch(new RegExp(`^# ${target}\\/\\n## ast\\.ts#[0-9A-F]{4} \\(\\d+ replacement`, "m"));
		}
		expect(text).not.toContain("# other");
		expect(details.totalReplacements).toBe(3);
		expect(details.scopePath).toBe("apps/**/*.ts, packages/**/*.ts, phases/**/*.ts");

		const invoker = queue.peekPendingInvoker();
		if (!invoker) throw new Error("Expected pending resolve invoker");
		await invoker({ action: "apply", reason: "apply multi-path ast edit" });
<<<<<<< HEAD
		for (const target of TARGETS) {
			const call = target === "other" ? "legacyWrap" : "modernWrap";
			expect(await Bun.file(path.join(dir, target, "ast.ts")).text()).toContain(
				`${call}(${target}Value, ${target}Arg)`,
			);
		}
	});

	it.each<ScopeCase>([
		{
			path: "apps/; packages/; phases/",
			dirs: THREE,
			files: ["ast.ts", "grep.txt"],
			scopePath: "apps/, packages/, phases/",
		},
		{
			path: "apps/grep.txt, packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{
			path: "apps/grep.txt;packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{
			path: "apps/grep.txt packages/grep.txt",
			dirs: TWO,
			files: ["grep.txt"],
			scopePath: "apps/grep.txt, packages/grep.txt",
		},
		{ path: '"packages/"', dirs: ["packages"], files: ["ast.ts", "grep.txt"], scopePath: "packages" },
		{
			path: "folder with spaces/",
			dirs: ["folder with spaces"],
			files: ["note.txt"],
			scopePath: "folder with spaces",
		},
	])("glob scopes `$path` to its entries", async ({ path: scope, dirs, files = [], scopePath }) => {
		const { text, details } = await run("find", { path: scope });
		const listed = dirs.flatMap(dir => files.map(file => `${dir}/${file}`));
		expect(details.files).toEqual(expect.arrayContaining(listed));
		expect(details.fileCount).toBe(listed.length);
		expect(details.scopePath).toBe(scopePath);
		if (dirs.length > 1) {
			const entry = files.length > 1 ? "(?:ast\\.ts|grep\\.txt)" : files[0]!.replace(".", "\\.");
			for (const dir of dirs)
				expect(text).toMatch(new RegExp(`^# ${dir}\\/\\n${files.map(() => entry).join("\\n")}$`, "m"));
		}
		for (const dir of TARGETS as readonly string[]) if (!dirs.includes(dir)) expect(text).not.toContain(`${dir}/`);
	});
=======

		expect(await Bun.file(path.join(tmp, "apps", "ast.ts")).text()).toContain("modernWrap(appsValue, appsArg)");
		expect(await Bun.file(path.join(tmp, "packages", "ast.ts")).text()).toContain(
			"modernWrap(packagesValue, packagesArg)",
		);
		expect(await Bun.file(path.join(tmp, "phases", "ast.ts")).text()).toContain("modernWrap(phasesValue, phasesArg)");
		expect(await Bun.file(path.join(tmp, "other", "ast.ts")).text()).toContain("legacyWrap(otherValue, otherArg)");
		await removeWithRetries(tmp);
	});

	it("find accepts a semicolon-delimited path list", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing glob tool");

		const result = await tool.execute("find-path-array", {
			path: "apps/; packages/; phases/",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string; files?: string[] } | undefined;

		expect(text).toMatch(/^# apps\/\n(?:ast\.ts|grep\.txt)\n(?:ast\.ts|grep\.txt)$/m);
		expect(text).toMatch(/^# packages\/\n(?:ast\.ts|grep\.txt)\n(?:ast\.ts|grep\.txt)$/m);
		expect(text).toMatch(/^# phases\/\n(?:ast\.ts|grep\.txt)\n(?:ast\.ts|grep\.txt)$/m);
		expect(details?.files).toEqual(
			expect.arrayContaining([
				"apps/ast.ts",
				"packages/ast.ts",
				"phases/ast.ts",
				"apps/grep.txt",
				"packages/grep.txt",
				"phases/grep.txt",
			]),
		);
		expect(text).not.toContain("other/ast.ts");
		expect(details?.fileCount).toBe(6);
		expect(details?.scopePath).toBe("apps/, packages/, phases/");
	});

	it("find expands delimited path entries", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing glob tool");

		for (const [name, entry] of [
			["comma", "apps/grep.txt, packages/grep.txt"],
			["semicolon", "apps/grep.txt;packages/grep.txt"],
			["space", "apps/grep.txt packages/grep.txt"],
		] as const) {
			const result = await tool.execute(`find-delimited-${name}`, {
				path: entry,
			});
			const text = getText(result);
			const details = result.details as { fileCount?: number; scopePath?: string; files?: string[] } | undefined;

			expect(text).toMatch(/^# apps\/\ngrep\.txt$/m);
			expect(text).toMatch(/^# packages\/\ngrep\.txt$/m);
			expect(text).not.toContain("phases");
			expect(text).not.toContain("other");
			expect(details?.fileCount).toBe(2);
			expect(details?.files).toEqual(expect.arrayContaining(["apps/grep.txt", "packages/grep.txt"]));
			expect(details?.scopePath).toBe("apps/grep.txt, packages/grep.txt");
		}
	});

	it("find keeps comma-delimited surviving entries when peers are missing", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing glob tool");

		const result = await tool.execute("find-delimited-missing", {
			path: "missing.txt, packages/grep.txt",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; missingPaths?: string[]; files?: string[] } | undefined;
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f

	it("glob keeps comma-delimited surviving entries when peers are missing", async () => {
		const { text, details } = await run("find", { path: "missing.txt, packages/grep.txt" });
		expect(text).toMatch(/^# packages\/\ngrep\.txt$/m);
		expect(text).toContain("Skipped missing paths: missing.txt");
		expect(text).not.toContain("apps");
		expect(details.fileCount).toBe(1);
		expect(details.files).toEqual(["packages/grep.txt"]);
		expect(details.missingPaths).toEqual(["missing.txt"]);
	});

<<<<<<< HEAD
	it("glob keeps paths outside cwd absolute", async () => {
		const outsideDir = await fs.mkdtemp(path.join(path.dirname(tempDir), "find-outside-"));
		tempDirs.push(outsideDir);
		await Bun.write(path.join(outsideDir, "outside.txt"), "outside\n");
		const { text, details } = await run("find", { path: outsideDir });
		const shown = outsideDir.replace(/\\/g, "/");
		expect(text).toContain(`# ${shown}/\noutside.txt`);
		expect(text).not.toContain("../");
		expect(details.fileCount).toBe(1);
		expect(details.files).toEqual([`${shown}/outside.txt`]);
		expect(details.scopePath).toBe(shown);
=======
	it("find keeps a single path that contains spaces", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing glob tool");

		const result = await tool.execute("find-space-directory", {
			path: "folder with spaces/",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string; files?: string[] } | undefined;

		expect(text).toMatch(/^# folder with spaces\/\nnote\.txt$/m);
		expect(details?.fileCount).toBe(1);
		expect(details?.files).toEqual(["folder with spaces/note.txt"]);
		expect(details?.scopePath).toBe("folder with spaces");
	});

	it("find accepts quoted directory patterns", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing glob tool");

		const result = await tool.execute("find-quoted-pattern", {
			path: '"packages/"',
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toContain("ast.ts");
		expect(text).toContain("grep.txt");
		expect(text).not.toContain("other/ast.ts");
		expect(details?.fileCount).toBe(2);
		expect(details?.scopePath).toBe("packages");
	});

	it("find keeps paths outside cwd absolute", async () => {
		const outsideDir = await fs.mkdtemp(path.join(path.dirname(tempDir), "find-outside-"));
		try {
			await Bun.write(path.join(outsideDir, "outside.txt"), "outside\n");
			const tools = await createTools(createTestSession(tempDir));
			const tool = tools.find(entry => entry.name === "find");
			expect(tool).toBeDefined();
			if (!tool) throw new Error("Missing glob tool");

			const result = await tool.execute("find-outside-cwd", {
				path: outsideDir,
			});
			const text = getText(result);
			const expectedPath = path.join(outsideDir, "outside.txt").replace(/\\/g, "/");
			const details = result.details as { fileCount?: number; scopePath?: string; files?: string[] } | undefined;

			expect(text).toContain(`# ${outsideDir.replace(/\\/g, "/")}/\noutside.txt`);
			expect(text).not.toContain("../");
			expect(details?.fileCount).toBe(1);
			expect(details?.files).toEqual([expectedPath]);
			expect(details?.scopePath).toBe(outsideDir.replace(/\\/g, "/"));
		} finally {
			await removeWithRetries(outsideDir);
		}
	});

	it("grep accepts a bare semicolon-delimited directory list", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("grep-bare-path-array", {
			pattern: "shared-needle",
			path: "apps; packages; phases",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toMatch(/^# apps\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# packages\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# phases\/\n## grep\.txt#[0-9A-F]{4}/m);
		expect(text).not.toContain("# other");
		expect(details?.fileCount).toBe(3);
		expect(details?.scopePath).toBe("apps, packages, phases");
	});

	it("grep keeps explicit files exact", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
		await fs.mkdir(path.join(tmp, "nested"), { recursive: true });
		await Bun.write(path.join(tmp, "alpha.txt"), "exact-needle alpha\n");
		await Bun.write(path.join(tmp, "beta.txt"), "exact-needle beta\n");
		await Bun.write(path.join(tmp, "nested", "alpha.txt"), "exact-needle nested alpha\n");
		await Bun.write(path.join(tmp, "nested", "beta.txt"), "exact-needle nested beta\n");

		const tools = await createTools(createTestSession(tmp));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("grep-exact-file-array", {
			pattern: "exact-needle",
			path: "alpha.txt; beta.txt",
		});
		const text = getText(result);
		const details = result.details as { fileCount?: number; scopePath?: string } | undefined;

		expect(text).toMatch(/^# alpha\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^# beta\.txt#[0-9A-F]{4}/m);
		expect(text).toContain("exact-needle alpha");
		expect(text).toContain("exact-needle beta");
		expect(text).not.toContain("nested");
		expect(details?.fileCount).toBe(2);
		expect(details?.scopePath).toBe("alpha.txt, beta.txt");
		await removeWithRetries(tmp);
	});

	it("grep keeps directory-prefixed globs out of subdirectories", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
		await Bun.write(path.join(tmp, "root.go"), "depth-needle root\n");
		await Bun.write(path.join(tmp, "internal", "awsapi", "client.go"), "depth-needle awsapi-root\n");
		await Bun.write(path.join(tmp, "internal", "awsapi", "svc", "nested.go"), "depth-needle awsapi-nested\n");
		await Bun.write(path.join(tmp, "internal", "crypto_util.go"), "depth-needle crypto-root\n");
		await Bun.write(path.join(tmp, "internal", "services", "kms", "crypto_kms.go"), "depth-needle kms\n");
		await Bun.write(path.join(tmp, "internal", "roles.go"), "depth-needle roles\n");

		const tools = await createTools(createTestSession(tmp));
		const tool = tools.find(entry => entry.name === "find");
		if (!tool) throw new Error("Missing grep tool");

		const dirGlob = getText(
			await tool.execute("grep-dir-glob", { pattern: "depth-needle", path: "internal/awsapi/*.go" }),
		);
		expect(dirGlob).toContain("awsapi-root");
		expect(dirGlob).not.toContain("awsapi-nested");

		const list = getText(
			await tool.execute("grep-dir-glob-list", {
				pattern: "depth-needle",
				path: "internal/crypto*; internal/roles.go",
			}),
		);
		expect(list).toContain("crypto-root");
		expect(list).toContain("roles");
		expect(list).not.toContain("kms");

		// An explicit `**` under a directory prefix still recurses.
		const deepGlob = getText(
			await tool.execute("grep-dir-deep-glob", { pattern: "depth-needle", path: "internal/awsapi/**/*.go" }),
		);
		expect(deepGlob).toContain("awsapi-root");
		expect(deepGlob).toContain("awsapi-nested");

		// A bare glob with no directory prefix still matches at any depth.
		const bareGlob = getText(await tool.execute("grep-bare-glob", { pattern: "depth-needle", path: "*.go" }));
		expect(bareGlob).toContain("awsapi-nested");
		expect(bareGlob).toContain("kms");
		const explicitCwdGlob = getText(
			await tool.execute("grep-explicit-cwd-glob", { pattern: "depth-needle", path: "./*.go" }),
		);
		expect(explicitCwdGlob).toContain("depth-needle root");
		expect(explicitCwdGlob).not.toContain("awsapi-root");
		const absoluteCwdGlob = getText(
			await tool.execute("grep-absolute-cwd-glob", { pattern: "depth-needle", path: path.join(tmp, "*.go") }),
		);
		expect(absoluteCwdGlob).toContain("depth-needle root");
		expect(absoluteCwdGlob).not.toContain("awsapi-root");
		const mixedGlobs = getText(
			await tool.execute("grep-mixed-globs", { pattern: "depth-needle", path: "*.go; ./root.go" }),
		);
		expect(mixedGlobs).toContain("awsapi-nested");
		// A bare glob listed beside a directory keeps matching at any depth.
		const globBesideDir = getText(
			await tool.execute("grep-glob-beside-dir", { pattern: "depth-needle", path: "*.go; internal/awsapi" }),
		);
		expect(globBesideDir).toContain("kms");
		expect(globBesideDir).toContain("awsapi-nested");
		await removeWithRetries(tmp);
	});

	it("grep renders only file headings that have child lines", async () => {
		const tools = await createTools(createTestSession(tempDir));
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("grep-no-empty-headings", {
			pattern: "shared-needle",
			path: "apps/; packages/; phases/",
		});
		const lines = getText(result).split("\n");

		for (let index = 0; index < lines.length; index += 1) {
			if (!lines[index].startsWith("#")) continue;
			const nextIndex = lines.findIndex((line, candidateIndex) => candidateIndex > index && line.trim().length > 0);
			expect(nextIndex, `heading ${lines[index]} should have rendered children`).toBeGreaterThan(index);
			if (lines[index].startsWith("##")) {
				expect(lines[nextIndex].startsWith("#")).toBe(false);
			} else if (!lines[nextIndex].startsWith("##")) {
				expect(lines[nextIndex].startsWith("#")).toBe(false);
			}
		}
	});

	it("grep explains match and context gutters with new format", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "search-path-lists-"));
		await Bun.write(path.join(tmp, "context.txt"), "#if FLAG\nneedle\n#endif\n");

		const tools = await createTools(
			createTestSession(tmp, {
				settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 1 }),
			}),
		);
		const tool = tools.find(entry => entry.name === "find");
		expect(tool).toBeDefined();
		if (!tool) throw new Error("Missing grep tool");

		const result = await tool.execute("grep-context-label", {
			pattern: "needle",
			path: "context.txt",
		});
		const text = getText(result);

		expect(text).toMatch(/ 1:#if FLAG/);
		expect(text).toMatch(/\*2:needle/);
		expect(text).toMatch(/ 3:#endif/);
		await removeWithRetries(tmp);
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
	});
});
