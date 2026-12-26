import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as capability from "@oh-my-pi/pi-coding-agent/capability";
import type { CapabilityResult } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	type InternalResource,
	type InternalUrl,
	InternalUrlRouter,
	LocalProtocolHandler,
	sessionResolveContext,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sshFileTransfer from "@oh-my-pi/pi-coding-agent/ssh/file-transfer";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadSummarizeEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { AstGrepTool } from "../../src/tools/ast-grep";
import { NameSearch } from "../../src/tools/jfind/name-search";
import { ContentSearch } from "../../src/tools/jfind/content-search";

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

/** Registers a `virtual://` scheme serving `docs` by name, with no backing file. */
function registerVirtualDocs(docs: Record<string, string>): void {
	InternalUrlRouter.instance().register({
		scheme: "virtual",
		spec: { backing: "virtual", selectors: "lines", immutable: true },
		async resolve(url: InternalUrl): Promise<InternalResource> {
			const host = url.rawHost || url.hostname;
			const pathname = url.rawPathname ?? url.pathname;
			const name = host ? (pathname && pathname !== "/" ? host + pathname : host) : "";
			const content = name
				? docs[name]
				: Object.keys(docs)
						.map(key => `- virtual://${key}`)
						.join("\n");
			if (content === undefined) throw new Error(`Virtual doc not found: ${name}`);
			return { url: url.href, content, contentType: "text/plain", size: Buffer.byteLength(content, "utf-8") };
		},
	});
}

/** No SSH hosts configured: ssh:// targets fall through to the mocked file transfer. */
function noSshCapabilities(): void {
	vi.spyOn(capability, "loadCapability").mockResolvedValue({
		items: [],
		all: [],
		warnings: [],
		providers: [],
	} as CapabilityResult<unknown>);
}

describe("ContentSearch internal URL resolution", () => {
	let tmpDir: string;
	let artifactsDir: string;
	let localRoot: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "grep-test-"));
		artifactsDir = path.join(tmpDir, "artifacts");
		localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });

		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		// A synthetic main session whose artifacts dir derives from its sessionFile (sessionFile.slice(0,-6)).
		AgentRegistry.global().register({
			id: "test-main",
			displayName: "test",
			kind: "main",
			session: null,
			sessionFile: `${artifactsDir}.jsonl`,
		});
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		resetActiveSkillsForTests();
		vi.restoreAllMocks();
	});

	function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
		return {
			cwd: tmpDir,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
			...overrides,
		};
	}

	/** Writes `files` (relative path → content) under `root`, creating directories. */
	async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
		for (const name in files) await Bun.write(path.join(root, name), files[name]!);
	}

	async function grep(pattern: string, target: string, session = createSession()) {
		const result = await new GrepTool(session).execute("grep", { pattern, path: target });
		return { text: getResultText(result), details: result.details };
	}

	async function glob(target: string, session = createSession()) {
		const result = await new GlobTool(session).execute("glob", { path: target });
		return { text: getResultText(result), details: result.details };
	}

	async function registerSkillDirectory(): Promise<string> {
		const skillDir = path.join(tmpDir, "skills", "demo");
		await writeFiles(skillDir, {
			"SKILL.md": "# Demo\n",
			"references/index.md": "install needle\n",
			"references/docs/guide.md": "deep needle\n",
		});
		setActiveSkills([skillOf(skillDir)]);
		return skillDir;
	}

	function skillOf(skillDir: string) {
		return {
			name: "demo",
			description: "demo skill",
			filePath: path.join(skillDir, "SKILL.md"),
			baseDir: skillDir,
			source: "test",
		};
	}

	it("lists skill:// directory subpaths through the read tool", async () => {
		const skillDir = await registerSkillDirectory();
		const result = await new ReadTool(createSession()).execute("read", { path: "skill://demo/references" });
		const text = getResultText(result);
		expect(text).toContain("index.md");
		expect(text).toContain("docs/");
		expect(result.details?.resolvedPath).toBe(path.join(skillDir, "references"));
	});

	it("resolves skill:// through session skills when active skill globals are empty", async () => {
		const skillDir = await registerSkillDirectory();
		resetActiveSkillsForTests();
		const result = await new ReadTool(createSession({ skills: [skillOf(skillDir)] })).execute("read", {
			path: "skill://demo",
		});
		expect(getResultText(result)).toContain("# Demo");
		expect(result.details?.resolvedPath).toBe(path.join(skillDir, "SKILL.md"));
	});

	it.each(["skill://demo/references", "skill://demo"])("walks %s for search and find", async target => {
		await registerSkillDirectory();
		const session = createSession({ hasEditTool: true });
<<<<<<< HEAD
		const { text } = await grep("deep needle", target, session);
		expect(text).toContain("deep needle");
		expect(text).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect((await glob(target, session)).text).toContain("guide.md");
=======
		const searchTool = new ContentSearch(session);
		const findTool = new NameSearch(session);

		const searchResult = await searchTool.execute("test-search", {
			pattern: "deep needle",
			path: "skill://demo/references",
		});
		const findResult = await findTool.execute("test-find", {
			path: "skill://demo/references",
		});

		const searchText = getResultText(searchResult);
		expect(searchText).toContain("deep needle");
		expect(searchText).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect(getResultText(findResult)).toContain("guide.md");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("reports a glob in a skill:// name through the nameless skill root's error", async () => {
		await registerSkillDirectory();
<<<<<<< HEAD
		for (const tool of [new GlobTool(createSession()), new GrepTool(createSession())]) {
			await expect(tool.execute("id-glob", { pattern: "needle", path: "skill://*/SKILL.md" })).rejects.toThrow(
				"skill:// URL requires a skill name",
			);
		}
	});
=======
		const session = createSession({ hasEditTool: true });
		const searchTool = new ContentSearch(session);
		const findTool = new NameSearch(session);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb

	it("keeps hashlines on mutable files when mixed with immutable skill:// inputs", async () => {
		await registerSkillDirectory();
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");
		const { text } = await grep(
			"needle",
			JSON.stringify(["skill://demo/references/index.md", "mixed.txt"]),
			createSession({ hasEditTool: true }),
		);
		expect(text).toMatch(/^# mixed\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^\*\d+:.*mixed needle/m);
	});

	it("greps the caller-bound full current branch without materializing a session file", async () => {
		const settings = Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 });
		cfgCompactionExperimentalContextManagement.set(settings, true);
		const branch = [
			{
				type: "message",
				id: "compacted-source",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "searchable pre-compaction needle", timestamp: 1 },
			},
		] as unknown as SessionEntry[];
		const sessionManager = {
			getBranch: () => branch,
			getSessionId: () => "grep-current-session",
		} as unknown as NonNullable<ToolSession["sessionManager"]>;
<<<<<<< HEAD
		const session = createSession({ settings, getSessionId: () => "grep-current-session", sessionManager });
		expect((await grep("pre-compaction needle", "history://current/full", session)).text).toContain(
			"searchable pre-compaction needle",
=======
		const tool = new ContentSearch(
			createSession({
				settings,
				getSessionId: () => "grep-current-session",
				sessionManager: manager,
			}),
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		);
	});

	it("searches every spill named in a semicolon-delimited local:// list (issue #14091)", async () => {
<<<<<<< HEAD
		await writeFiles(localRoot, { "44.log": "alpha needle\n", "43.log": "beta needle\n" });
		const { text } = await grep("needle", "local://44.log;local://43.log");
		for (const part of ["44.log", "43.log", "alpha needle", "beta needle"]) expect(text).toContain(part);
=======
		await Bun.write(path.join(artifactsDir, "local", "44.log"), "alpha needle\n");
		await Bun.write(path.join(artifactsDir, "local", "43.log"), "beta needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession();
		const tool = new ContentSearch(session);

		const result = await tool.execute("spill-list", {
			pattern: "needle",
			path: "local://44.log;local://43.log",
		});

		const text = getResultText(result);
		// Both spills are searched — the list is two resources, not one URI.
		expect(text).toContain("44.log");
		expect(text).toContain("43.log");
		expect(text).toContain("alpha needle");
		expect(text).toContain("beta needle");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("searches and globs a mixed internal URL and local path semicolon list", async () => {
		await writeFiles(localRoot, { "1.log": "spill needle\n", "PLAN.md": "# Plan\n" });
		await Bun.write(path.join(tmpDir, "notes.txt"), "local needle\n");

<<<<<<< HEAD
		const { text } = await grep("needle", "local://1.log;notes.txt");
		for (const part of ["1.log", "spill needle", "notes.txt", "local needle"]) expect(text).toContain(part);
=======
		const text = getResultText(
			await new ContentSearch(createSession()).execute("mixed-url-local", {
				pattern: "needle",
				path: "local://1.log;notes.txt",
			}),
		);

		// Both targets are searched — the list is not one local:// URI.
		expect(text).toContain("1.log");
		expect(text).toContain("spill needle");
		expect(text).toContain("notes.txt");
		expect(text).toContain("local needle");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(text).not.toContain("1.log;notes.txt");

<<<<<<< HEAD
		const globbed = (await glob("local://PLAN.md;notes.txt")).text;
		expect(globbed).toContain("PLAN.md");
		expect(globbed).toContain("notes.txt");
		expect(globbed).not.toContain("local://PLAN.md;notes.txt");
	});

	it("splits a URL-first semicolon list followed by a host glob for find and search", async () => {
		await writeFiles(localRoot, { "notes.md": "local needle\n" });
		await writeFiles(tmpDir, { "src/example.ts": "host needle\n" });
		const globbed = (await glob("local://notes.md;src/*.ts")).text;
		expect(globbed).toContain("notes.md");
		expect(globbed).toContain("example.ts");
		const { text } = await grep("needle", "local://notes.md;src/*.ts");
		expect(text).toContain("local needle");
		expect(text).toContain("host needle");
	});

	it("reports a missing host path after a URL-first semicolon entry", async () => {
		await writeFiles(localRoot, { "notes.md": "# Notes\n" });
		const { text, details } = await glob("local://notes.md;missing");
		expect(text).toContain("notes.md");
		expect(text).toContain("Skipped missing paths: missing");
		expect(details?.missingPaths).toEqual(["missing"]);
=======
	it("globs a mixed internal URL and local path semicolon list", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "PLAN.md"), "# Plan\n");
		await Bun.write(path.join(tmpDir, "notes.txt"), "local\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const text = getResultText(
			await new NameSearch(createSession()).execute("glob-mixed-url-local", {
				path: "local://PLAN.md;notes.txt",
			}),
		);

		expect(text).toContain("PLAN.md");
		expect(text).toContain("notes.txt");
		expect(text).not.toContain("local://PLAN.md;notes.txt");
	});

	it("splits a URL-first semicolon list followed by a host glob for find and search", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "notes.md"), "local needle\n");
		await fs.mkdir(path.join(tmpDir, "src"));
		await Bun.write(path.join(tmpDir, "src", "example.ts"), "host needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });
		const session = createSession();

		const globText = getResultText(
			await new NameSearch(session).execute("glob-url-first-host-glob", {
				path: "local://notes.md;src/*.ts",
			}),
		);
		const grepText = getResultText(
			await new ContentSearch(session).execute("grep-url-first-host-glob", {
				pattern: "needle",
				path: "local://notes.md;src/*.ts",
			}),
		);

		expect(globText).toContain("notes.md");
		expect(globText).toContain("example.ts");
		expect(grepText).toContain("local needle");
		expect(grepText).toContain("host needle");
	});

	it("reports a missing host path after a URL-first semicolon entry", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "notes.md"), "# Notes\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const result = await new NameSearch(createSession()).execute("glob-url-first-missing-host", {
			path: "local://notes.md;missing",
		});

		expect(getResultText(result)).toContain("notes.md");
		expect(getResultText(result)).toContain("Skipped missing paths: missing");
		expect(result.details?.missingPaths).toEqual(["missing"]);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("keeps a single internal URL with a semicolon in its path whole", async () => {
		await writeFiles(localRoot, { "report;": "semicolon needle\n", report: "plain needle\n" });
		const local = (await grep("needle", "local://report;")).text;
		expect(local).toContain("semicolon needle");
		expect(local).not.toContain("plain needle");

<<<<<<< HEAD
		registerVirtualDocs({ "report;version:abc": "opaque needle\n", report: "plain needle\n" });
		const opaque = (await grep("needle", "virtual://report;version:abc")).text;
		expect(opaque).toContain("opaque needle");
		expect(opaque).not.toContain("plain needle");
=======
		const text = getResultText(
			await new ContentSearch(createSession()).execute("semicolon", { pattern: "needle", path: "local://report;" }),
		);
		expect(text).toContain("semicolon needle");
		expect(text).not.toContain("plain needle");

		registerVirtualDocs(
			new Map([
				["report;version:abc", "opaque needle\n"],
				["report", "plain needle\n"],
			]),
		);
		const opaqueTailText = getResultText(
			await new ContentSearch(createSession()).execute("semicolon-opaque-tail", {
				pattern: "needle",
				path: "virtual://report;version:abc",
			}),
		);
		expect(opaqueTailText).toContain("opaque needle");
		expect(opaqueTailText).not.toContain("plain needle");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("retains line-range selectors on a semicolon-containing URL in search", async () => {
		await writeFiles(localRoot, {
			"report;version.md": "first needle\nsecond needle\nthird needle\n",
			report: "wrong report needle\n",
		});
		await Bun.write(path.join(tmpDir, "version.md"), "wrong line 1\nwrong host needle\n");
<<<<<<< HEAD
		const { text } = await grep("needle", "local://report;version.md:2-2");
=======
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const text = getResultText(
			await new ContentSearch(createSession()).execute("semicolon-url-range", {
				pattern: "needle",
				path: "local://report;version.md:2-2",
			}),
		);

>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(text).toContain("second needle");
		for (const part of ["first needle", "third needle", "wrong report needle", "wrong host needle"]) {
			expect(text).not.toContain(part);
		}
	});

	it("preserves globs rooted in an existing semicolon-containing URL directory for find and search", async () => {
<<<<<<< HEAD
		await writeFiles(localRoot, {
			"reports;old/archived.md": "archived needle\n",
			"reports;old/notes.txt": "ignored text needle\n",
			"reports/decoy.md": "decoy report needle\n",
		});
		await writeFiles(tmpDir, { "old/decoy.md": "decoy host needle\n" });
		expect((await glob("local://reports;old/*.md")).details?.files).toEqual(["local://reports;old/archived.md"]);
		const { text, details } = await grep("needle", "local://reports;old/*.md");
		expect(details?.files).toEqual(["local://reports;old/archived.md"]);
		expect(text).toContain("archived needle");
		expect(text).not.toContain("ignored text needle");
		expect(text).not.toContain("decoy");
=======
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(localRoot, "reports;old"), { recursive: true });
		await fs.mkdir(path.join(localRoot, "reports"), { recursive: true });
		await fs.mkdir(path.join(tmpDir, "old"), { recursive: true });
		await Bun.write(path.join(localRoot, "reports;old", "archived.md"), "archived needle\n");
		await Bun.write(path.join(localRoot, "reports;old", "notes.txt"), "ignored text needle\n");
		await Bun.write(path.join(localRoot, "reports", "decoy.md"), "decoy report needle\n");
		await Bun.write(path.join(tmpDir, "old", "decoy.md"), "decoy host needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });
		const session = createSession();

		const globResult = await new NameSearch(session).execute("glob-semicolon-dir", {
			path: "local://reports;old/*.md",
		});
		const grepResult = await new ContentSearch(session).execute("grep-semicolon-dir", {
			pattern: "needle",
			path: "local://reports;old/*.md",
		});

		expect(globResult.details?.files).toEqual(["local://reports;old/archived.md"]);
		expect(grepResult.details?.files).toEqual(["local://reports;old/archived.md"]);
		const grepText = getResultText(grepResult);
		expect(grepText).toContain("archived needle");
		expect(grepText).not.toContain("ignored text needle");
		expect(grepText).not.toContain("decoy");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("preserves ssh:// permission and file-size errors instead of splitting on a semicolon", async () => {
		noSshCapabilities();
		await Bun.write(path.join(tmpDir, "version.md"), "wrong host needle\n");
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("file");
<<<<<<< HEAD
		const wrong = { bytes: new TextEncoder().encode("wrong remote needle\n"), truncated: false };
		const readSpy = vi.spyOn(sshFileTransfer, "readRemoteFile");
		const target = "ssh://h/report;version.md";
		for (const [answer, error] of [
			[
				async () => {
					throw new Error("head: cannot open '/report;version.md' for reading: Permission denied");
				},
				/Permission denied/i,
			],
			[async () => ({ bytes: new Uint8Array(1024 * 1024), truncated: true }), /1 MiB/],
		] as const) {
			readSpy.mockImplementation(async (_target, remotePath) =>
				remotePath === "/report;version.md" ? answer() : wrong,
			);
			await expect(grep("needle", target)).rejects.toThrow(error);
			await expect(glob(target)).rejects.toThrow(error);
			expect(readSpy).not.toHaveBeenCalledWith(expect.anything(), "/report", expect.anything());
		}
=======
		const readSpy = vi.spyOn(sshFileTransfer, "readRemoteFile").mockImplementation(async (_target, remotePath) => {
			if (remotePath === "/report;version.md") {
				throw new Error("head: cannot open '/report;version.md' for reading: Permission denied");
			}
			return { bytes: new TextEncoder().encode("wrong remote needle\n"), truncated: false };
		});
		const session = createSession();

		await expect(
			new ContentSearch(session).execute("ssh-semicolon-perm-grep", {
				pattern: "needle",
				path: "ssh://h/report;version.md",
			}),
		).rejects.toThrow(/Permission denied/i);
		await expect(
			new NameSearch(session).execute("ssh-semicolon-perm-glob", {
				path: "ssh://h/report;version.md",
			}),
		).rejects.toThrow(/Permission denied/i);
		expect(readSpy).not.toHaveBeenCalledWith(expect.anything(), "/report", expect.anything());

		readSpy.mockImplementation(async (_target, remotePath) => {
			if (remotePath === "/report;version.md") {
				return { bytes: new Uint8Array(1024 * 1024), truncated: true };
			}
			return { bytes: new TextEncoder().encode("wrong remote needle\n"), truncated: false };
		});
		await expect(
			new ContentSearch(session).execute("ssh-semicolon-size-grep", {
				pattern: "needle",
				path: "ssh://h/report;version.md",
			}),
		).rejects.toThrow(/1 MiB/);
		await expect(
			new NameSearch(session).execute("ssh-semicolon-size-glob", {
				path: "ssh://h/report;version.md",
			}),
		).rejects.toThrow(/1 MiB/);
		expect(readSpy).not.toHaveBeenCalledWith(expect.anything(), "/report", expect.anything());
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("splits a missing agent result field from a following local file instead of searching null", async () => {
		await Bun.write(
			path.join(artifactsDir, "worker.md"),
			JSON.stringify({ report: "agent report needle", "report;version": "kept semicolon needle", empty: null }),
		);
		await Bun.write(path.join(tmpDir, "README.md"), "readme needle\n");

<<<<<<< HEAD
		const listed = (await grep("needle", "agent://worker/report;README.md")).text;
		expect(listed).toContain("agent report needle");
		expect(listed).toContain("readme needle");

		const kept = (await grep("needle", "agent://worker/report;version")).text;
		expect(kept).toContain("kept semicolon needle");
		expect(kept).not.toContain("agent report needle");

		expect((await grep("null", "agent://worker/empty")).text).toContain("null");
=======
		const listed = getResultText(
			await new ContentSearch(session).execute("agent-field-list", {
				pattern: "needle",
				path: "agent://worker/report;README.md",
			}),
		);
		expect(listed).toContain("agent report needle");
		expect(listed).toContain("readme needle");

		const kept = getResultText(
			await new ContentSearch(session).execute("agent-semicolon-field", {
				pattern: "needle",
				path: "agent://worker/report;version",
			}),
		);
		expect(kept).toContain("kept semicolon needle");
		expect(kept).not.toContain("agent report needle");

		const realNull = getResultText(
			await new ContentSearch(session).execute("agent-null-field", {
				pattern: "null",
				path: "agent://worker/empty",
			}),
		);
		expect(realNull).toContain("null");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("reads and searches a missing agent field as the null sentinel", async () => {
		await Bun.write(path.join(artifactsDir, "worker.md"), JSON.stringify({ report: "agent report needle" }));
		const session = createSession();
		const filesystem = new InternalUrlFilesystem({ context: sessionResolveContext(session), tier: "read" });
		const opened = await filesystem.handle({
			op: ShellFsOp.Open,
			path: "agent://worker/missing",
			open: { read: true, write: false, append: false, truncate: false, create: false, createNew: false },
		});
		expect(opened.error).toBeUndefined();
		if (opened.handle === undefined) throw new Error("open returned no handle");
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle: opened.handle, offset: 0n, length: 16 });
		await filesystem.handle({ op: ShellFsOp.Close, handle: opened.handle });
		expect(new TextDecoder().decode(read.data)).toBe("null");

<<<<<<< HEAD
		const { text } = await grep("null", "agent://worker/missing", session);
=======
		const text = getResultText(
			await new ContentSearch(session).execute("agent-missing-field", {
				pattern: "null",
				path: "agent://worker/missing",
			}),
		);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(text).toContain("null");
		expect(text).not.toContain("JSON path not found");
	});

	it("searches virtual internal URL content without a backing file, honoring line ranges", async () => {
		registerVirtualDocs({ "doc.md": "needle outside range\nmiddle line\nneedle inside range\n" });
		const whole = await grep("needle", "virtual://doc.md");
		expect(whole.text).toContain("needle outside range");
		expect(whole.details?.files).toEqual(["virtual://doc.md"]);

<<<<<<< HEAD
		const ranged = (await grep("needle", "virtual://doc.md:3-3")).text;
		expect(ranged).toContain("needle inside range");
		expect(ranged).not.toContain("needle outside range");
=======
		const session = createSession();
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: "virtual://doc.md",
		});

		const text = getResultText(result);
		expect(text).toContain("needle in virtual content");
		expect(result.details?.files).toEqual(["virtual://doc.md"]);
	});

	it("applies line ranges when searching virtual internal URL content", async () => {
		registerVirtualDocs(new Map([["doc.md", "needle outside range\nmiddle line\nneedle inside range\n"]]));

		const session = createSession();
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: "virtual://doc.md:3-3",
		});

		const text = getResultText(result);
		expect(text).toContain("needle inside range");
		expect(text).not.toContain("needle outside range");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("keeps in-range virtual matches that fall after the result cap (ranged probe)", async () => {
		// >INTERNAL_TOTAL_CAP (2000) matching lines precede the selected range; the
		// native probe must not stop at the cap before range filtering.
<<<<<<< HEAD
		registerVirtualDocs({ "big.md": `${Array.from({ length: 2100 }, (_, i) => `needle ${i + 1}`).join("\n")}\n` });
		expect((await grep("needle", "virtual://big.md:2090-2100")).text).toContain("needle 2095");
	});

	it("truncates a multibyte virtual match by UTF-8 bytes and labels the notice bytes", async () => {
		// Regression for #10888: "needle " + "é"*300 is 307 chars but 607 bytes; the 512-byte cap trims it.
		registerVirtualDocs({ "mb.md": `needle ${"é".repeat(300)}\n` });
		const { text, details } = await grep("needle", "virtual://mb.md");
=======
		const content = `${Array.from({ length: 2100 }, (_, i) => `needle ${i + 1}`).join("\n")}\n`;
		registerVirtualDocs(new Map([["big.md", content]]));
		const tool = new ContentSearch(createSession());
		const result = await tool.execute("ranged-cap", { pattern: "needle", path: "virtual://big.md:2090-2100" });
		expect(getResultText(result)).toContain("needle 2095");
	});

	it("truncates a multibyte virtual match by UTF-8 bytes and labels the notice bytes", async () => {
		// Regression for #10888: virtual-resource matches must truncate in the
		// same unit as on-disk matches (bytes), and the notice must say so.
		// "needle " + "é"*300 is 307 chars but 607 bytes; a char cap of 512 would
		// leave it whole, the byte cap trims it.
		const line = `needle ${"é".repeat(300)}`;
		registerVirtualDocs(new Map([["mb.md", `${line}\n`]]));
		const result = await new ContentSearch(createSession()).execute("mb-virtual", {
			pattern: "needle",
			path: "virtual://mb.md",
		});
		const text = getResultText(result);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect((text.match(/é/g) ?? []).length).toBeLessThan(300);
		expect(details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
		expect(formatOutputNotice(details?.meta)).toContain("Some lines truncated to 512 bytes");
	});

<<<<<<< HEAD
	it("windows a long line around a match far into it, also for a cross-line look-ahead", async () => {
		registerVirtualDocs({
			"long.md": `${"a".repeat(12_000)}deadline [s120]${"b".repeat(2_400)}\n`,
			"ahead.md": `${"a".repeat(12_000)}needle\nend\n`,
=======
	it("shows a match far into a long line instead of only the line's start", async () => {
		const line = `${"a".repeat(12_000)}deadline [s120]${"b".repeat(2_400)}`;
		registerVirtualDocs(new Map([["long.md", `${line}\n`]]));
		const result = await new ContentSearch(createSession()).execute("long-line", {
			pattern: "deadline \\[s120\\]",
			path: "virtual://long.md",
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		});
		const { text, details } = await grep("deadline \\[s120\\]", "virtual://long.md");
		expect(text).toMatch(/\.\.\.a+deadline \[s120\]b+\.\.\. \[col 12001\]/);
<<<<<<< HEAD
		expect(details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
		expect((await grep("needle(?=\\nend)", "virtual://ahead.md")).text).toMatch(/\.\.\.a+needle \[col 12001\]/);
=======
		expect(result.details?.meta?.limits?.columnTruncated).toEqual({ maxColumn: 512, unit: "bytes" });
	});

	it("windows a long line around a cross-line look-ahead match", async () => {
		registerVirtualDocs(new Map([["ahead.md", `${"a".repeat(12_000)}needle\nend\n`]]));
		const result = await new ContentSearch(createSession()).execute("long-line-ahead", {
			pattern: "needle(?=\\nend)",
			path: "virtual://ahead.md",
		});
		expect(getResultText(result)).toMatch(/\.\.\.a+needle \[col 12001\]/);
	});

	it("rejects a malformed selector on a selector-capable internal URL instead of widening the search", async () => {
		const session = createSession();
		const tool = new ContentSearch(session);
		await expect(tool.execute("bad-sel", { pattern: "needle", path: "local://5.log:-10" })).rejects.toThrow(
			/invalid selector/i,
		);
		await expect(tool.execute("bad-mixed", { pattern: "needle", path: "local://5.log:1-1:-10" })).rejects.toThrow(
			/invalid selector/i,
		);
		// Multi-range colon compounds are rejected by read's parseSel; search must match.
		await expect(tool.execute("bad-multi", { pattern: "needle", path: "local://5.log:1-1:1-2" })).rejects.toThrow(
			/invalid selector/i,
		);
		// A `conflicts` display chunk is not valid in a range compound (only `raw` is).
		await expect(
			tool.execute("bad-conflicts", { pattern: "needle", path: "local://5.log:conflicts:1-1" }),
		).rejects.toThrow(/invalid selector/i);
	});

	it("makes read reject the same malformed internal-URL selector compounds search does", async () => {
		const session = createSession();
		const read = new ReadTool(session);
		// read.ts rejects a peeled internal-URL selector whose parseSel kind is "none"
		// before resolving the resource, so local://5.log need not exist. (`:-10` alone is
		// a valid read tail; search rejects it because it cannot filter by tail.)
		await expect(read.execute("read-bad-neg", { path: "local://5.log:-10-3" })).rejects.toThrow(/invalid selector/i);
		await expect(read.execute("read-bad-multi", { path: "local://5.log:1-1:1-2" })).rejects.toThrow(
			/invalid selector/i,
		);
		await expect(read.execute("read-bad-conflicts", { path: "local://5.log:conflicts:1-1" })).rejects.toThrow(
			/invalid selector/i,
		);
	});

	it("expands omp:// root to search embedded documentation files", async () => {
		const session = createSession();
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "Exact regex search over file contents across files",
			path: "omp://",
		});

		const text = getResultText(result);
		expect(text).toContain("# omp://tools/find-content-search.md");
		expect(text).toContain("Exact regex search over file contents across files");
	});

	it("walks an omp:// docs subdirectory and names hits by URL without edit anchors", async () => {
		const session = createSession({ hasEditTool: true });
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "Read files, directories, archives",
			path: "omp://tools",
		});

		const text = getResultText(result);
		expect(result.details?.files).toContain("omp://tools/read.md");
		expect(text).toContain("Read files, directories, archives");
		expect(text).not.toMatch(/omp:\/\/tools\/read\.md#[0-9A-F]{4}/);
	});

	it("globs omp:// docs by URL pattern", async () => {
		const text = getResultText(
			await new NameSearch(createSession()).execute("glob-omp", { path: "omp://tools/*.md" }),
		);

		expect(text).toContain("omp://tools/read.md");
		expect(text).toContain("omp://tools/find-content-search.md");
	});

	it("resolves local:// URLs before file-name lookup", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "PLAN.md"), "# Plan\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession();
		const tool = new NameSearch(session);

		const result = await tool.execute("test-call", {
			path: "local://PLAN.md",
		});

		const text = getResultText(result);
		expect(text).toContain("PLAN.md");
	});

	it("walks local:// directory subpaths for read and find", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(localRoot, "notes"), { recursive: true });
		await Bun.write(path.join(localRoot, "notes", "PLAN.md"), "# Plan\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession({ hasEditTool: true });
		const readResult = await new ReadTool(session).execute("test-read", { path: "local://notes" });
		const findResult = await new NameSearch(session).execute("test-find", {
			path: "local://notes",
		});
		const dirResource = await InternalUrlRouter.instance().resolve("local://notes");

		const readText = getResultText(readResult);
		expect(readText).toContain("PLAN.md");
		// Directory listings must stay immutable so hashline edit anchors never key on a directory path.
		expect(readText).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect(dirResource.immutable).toBe(true);
		expect(getResultText(findResult)).toContain("PLAN.md");
	});

	it("keeps hashline anchors when searching mutable local:// sources", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "plan.md"), "alpha line\nbeta needle line\ngamma line\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession({ hasEditTool: true });
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: "local://plan.md",
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
		// Mutable local:// sources keep a hashline section header plus numbered match lines.
		expect(text).toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect(text).toMatch(/^\*\d+:.*needle/m);
	});

	it("accepts the single-slash local:/ spelling in find and search like read", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(localRoot, "notes"), { recursive: true });
		await Bun.write(path.join(localRoot, "notes", "plan.md"), "beta needle line\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });
		const session = createSession();

		const findResult = await new NameSearch(session).execute("find-single-slash", { path: "local:/notes" });
		const searchResult = await new ContentSearch(session).execute("search-single-slash", {
			pattern: "needle",
			path: "local:/notes/plan.md",
		});

		expect(getResultText(findResult)).toContain("plan.md");
		expect(getResultText(searchResult)).toContain("beta needle line");
	});

	it("honors a line selector on the single-slash local:/ spelling in search", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "notes.md"), "first needle\nsecond needle\nthird needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const text = getResultText(
			await new ContentSearch(createSession()).execute("search-alias-selector", {
				pattern: "needle",
				path: "local:/notes.md:2-2",
			}),
		);

		expect(text).toContain("second needle");
		expect(text).not.toContain("first needle");
		expect(text).not.toContain("third needle");
	});

	it("reports a glob in a skill:// name through the nameless skill root's error", async () => {
		await registerSkillDirectory();

		for (const tool of [new NameSearch(createSession()), new ContentSearch(createSession())]) {
			await expect(tool.execute("id-glob", { pattern: "needle", path: "skill://*/SKILL.md" })).rejects.toThrow(
				"skill:// URL requires a skill name",
			);
		}
	});

	it("greps a local:// directory, naming hits by URL with anchors on the backing file", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(localRoot, "notes"), { recursive: true });
		await Bun.write(path.join(localRoot, "notes", "a b.md"), "alpha\nbeta needle\n");
		await Bun.write(path.join(localRoot, "notes", "c.txt"), "no match\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const result = await new ContentSearch(createSession({ hasEditTool: true })).execute("local-dir", {
			pattern: "needle",
			path: "local://notes",
		});

		const text = getResultText(result);
		// Raw entry names come back percent-encoded, exactly as `read` accepts them.
		expect(result.details?.files).toEqual(["local://notes/a%20b.md"]);
		expect(text).toMatch(/local:\/\/notes\/a%20b\.md#[0-9A-F]{4}/);
		expect(text).toMatch(/^\*\d+:.*beta needle/m);
	});

	it("searches a local:// directory listed beside a `!glob` exclusion", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(localRoot, "notes"), { recursive: true });
		await Bun.write(path.join(localRoot, "notes", "a.md"), "kept needle\n");
		await Bun.write(path.join(localRoot, "notes", "a.test.md"), "excluded needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const result = await new ContentSearch(createSession()).execute("local-exclude", {
			pattern: "needle",
			path: "local://notes;!*.test.md",
		});
		expect(result.details?.files).toEqual(["local://notes/a.md"]);
	});

	it("runs ast_grep over a local:// file", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "util.ts"), "export function greet() {\n\treturn 1;\n}\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const result = await new AstGrepTool(createSession()).execute("ast-local", {
			pat: "function $NAME() { $$$BODY }",
			path: "local://util.ts",
		});

		expect(result.details?.files).toEqual(["local://util.ts"]);
		expect(getResultText(result)).toContain("function greet()");
	});

	it("expands a glob in the first local:// segment for find and search", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "draft-plan.md"), "gamma needle\n");
		await Bun.write(path.join(localRoot, "notes.txt"), "gamma needle\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });
		const session = createSession();

		const findText = getResultText(await new NameSearch(session).execute("find-root-glob", { path: "local://*.md" }));
		const searchText = getResultText(
			await new ContentSearch(session).execute("search-root-glob", { pattern: "needle", path: "local://*.md" }),
		);

		expect(findText).toContain("draft-plan.md");
		expect(findText).not.toContain("notes.txt");
		expect(searchText).toContain("draft-plan.md");
		expect(searchText).not.toContain("notes.txt");
	});

	it("read local://<name>:<sel> honors URL selector even when a sibling literal `<name>:<sel>` file exists (issue #4618)", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		// Base file targeted by `local://notes.md`; selector should slice this one.
		await Bun.write(
			path.join(localRoot, "notes.md"),
			`${Array.from({ length: 10 }, (_, i) => `url-target line ${i + 1}`).join("\n")}\n`,
		);
		// Sibling literal `notes.md:1-2` under the same local root — must NOT
		// shadow the URL selector semantics of `local://notes.md:1-2`.
		await Bun.write(path.join(localRoot, "notes.md:1-2"), "sibling literal shadow\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession({ hasEditTool: true });
		cfgReadSummarizeEnabled.set(session.settings, false);
		const result = await new ReadTool(session).execute("test-read-local-url-selector", {
			path: "local://notes.md:1-2",
		});

		const text = getResultText(result);
		// The base file was targeted (URL selector semantics preserved), not the
		// sibling literal. Content check is enough — the read tool's context
		// expansion around the requested range is unrelated to the shadow bug.
		expect(text).toContain("url-target line 1");
		expect(text).toContain("url-target line 2");
		expect(text).not.toContain("sibling literal shadow");
	});

	it("keeps hashlines on mutable files when mixed with immutable skill:// inputs", async () => {
		await registerSkillDirectory();
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");

		const session = createSession({ hasEditTool: true });
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: JSON.stringify(["skill://demo/references/index.md", "mixed.txt"]),
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
		// Mutable mixed.txt keeps hashlines somewhere in the output.
		expect(text).toMatch(/^# mixed\.txt#[0-9A-F]{4}/m);
		expect(text).toMatch(/^\*\d+:.*mixed needle/m);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("emits forward-only, deduplicated context lines for adjacent virtual matches", async () => {
		registerVirtualDocs({ "doc.md": "l1\nneedle a\nl3\nneedle b\nl5\nl6\nl7\nl8\n" });
		const session = createSession({
			settings: Settings.isolated({ "grep.contextBefore": 1, "grep.contextAfter": 3 }),
		});
<<<<<<< HEAD
		const lineNumbers = (await grep("needle", "virtual://doc.md", session)).text
=======
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: "virtual://doc.md",
		});

		const text = getResultText(result);
		const lineNumbers = text
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
			.split("\n")
			.map(line => /^[* ](\d+)\|/.exec(line)?.[1])
			.filter((n): n is string => n !== undefined)
			.map(Number);
		expect(lineNumbers.length).toBeGreaterThan(0);
		for (let i = 1; i < lineNumbers.length; i++) expect(lineNumbers[i]).toBeGreaterThan(lineNumbers[i - 1]);
		// Context between the two matches appears exactly once.
		expect(lineNumbers.filter(n => n === 3)).toHaveLength(1);
	});

<<<<<<< HEAD
	it("matches an RE2 inline-flag pattern on a virtual resource and across mixed local and virtual scopes", async () => {
		await Bun.write(path.join(tmpDir, "local.txt"), "needle local\n");
		registerVirtualDocs({ "doc.md": "needle virtual\n" });
		expect((await grep("(?i)NEEDLE", "virtual://doc.md")).text).toContain("needle virtual");
		const { text } = await grep("(?i)NEEDLE", `${path.join(tmpDir, "local.txt")}; virtual://doc.md`);
		expect(text).toContain("needle local");
		expect(text).toContain("needle virtual");
	});

	it("rejects malformed selector compounds on internal URLs in search and read alike", async () => {
		// Search cannot filter by a tail, so `:-10` is rejected there; read accepts it.
		for (const target of ["local://5.log:-10", "local://5.log:1-1:-10"]) {
			await expect(grep("needle", target)).rejects.toThrow(/invalid selector/i);
		}
		// Multi-range compounds and a `conflicts` chunk in a range compound (only `raw` is valid); read rejects these
		// before resolving the resource, so local://5.log need not exist.
		const read = new ReadTool(createSession());
		for (const target of ["local://5.log:1-1:1-2", "local://5.log:conflicts:1-1"]) {
			await expect(grep("needle", target)).rejects.toThrow(/invalid selector/i);
			await expect(read.execute("read", { path: target })).rejects.toThrow(/invalid selector/i);
		}
		await expect(read.execute("read", { path: "local://5.log:-10-3" })).rejects.toThrow(/invalid selector/i);
	});

	it("greps and globs omp:// documentation by URL without edit anchors", async () => {
		const root = (await grep("Grep file contents with a regex across files", "omp://")).text;
		expect(root).toContain("# omp://tools/grep.md");
		expect(root).toContain("Grep file contents with a regex across files");

		const { text, details } = await grep(
			"Read files, directories, archives",
			"omp://tools",
			createSession({ hasEditTool: true }),
		);
		expect(details?.files).toContain("omp://tools/read.md");
		expect(text).toContain("Read files, directories, archives");
		expect(text).not.toMatch(/omp:\/\/tools\/read\.md#[0-9A-F]{4}/);

		const globbed = (await glob("omp://tools/*.md")).text;
		expect(globbed).toContain("omp://tools/read.md");
		expect(globbed).toContain("omp://tools/grep.md");
	});

	it("resolves local:// URLs before file-name lookup", async () => {
		await writeFiles(localRoot, { "PLAN.md": "# Plan\n" });
		expect((await glob("local://PLAN.md")).text).toContain("PLAN.md");
	});

	it("walks local:// directory subpaths for read and find", async () => {
		await writeFiles(localRoot, { "notes/PLAN.md": "# Plan\n" });
		const session = createSession({ hasEditTool: true });
		const readText = getResultText(await new ReadTool(session).execute("read", { path: "local://notes" }));
		expect(readText).toContain("PLAN.md");
		// Directory listings must stay immutable so hashline edit anchors never key on a directory path.
		expect(readText).not.toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect((await InternalUrlRouter.instance().resolve("local://notes")).immutable).toBe(true);
		expect((await glob("local://notes", session)).text).toContain("PLAN.md");
	});

	it("keeps hashline anchors when searching mutable local:// sources", async () => {
		await writeFiles(localRoot, { "plan.md": "alpha line\nbeta needle line\ngamma line\n" });
		const { text } = await grep("needle", "local://plan.md", createSession({ hasEditTool: true }));
		expect(text).toMatch(/^\[[^#\r\n]+#[0-9A-F]{4}\]$/m);
		expect(text).toMatch(/^\*\d+:.*needle/m);
	});

	it("accepts the single-slash local:/ spelling in find and search like read, selectors included", async () => {
		await writeFiles(localRoot, {
			"notes/plan.md": "beta needle line\n",
			"notes.md": "first needle\nsecond needle\n",
=======
	it("matches an RE2 inline-flag pattern on a virtual resource (native dialect, not JS RegExp)", async () => {
		registerVirtualDocs(new Map([["doc.md", "needle here\n"]]));
		const tool = new ContentSearch(createSession());
		const result = await tool.execute("re2-virtual", { pattern: "(?i)NEEDLE", path: "virtual://doc.md" });
		expect(getResultText(result)).toContain("needle");
	});

	it("applies an RE2 inline-flag pattern across mixed local and virtual scopes", async () => {
		await Bun.write(path.join(tmpDir, "local.txt"), "needle local\n");
		registerVirtualDocs(new Map([["doc.md", "needle virtual\n"]]));
		const tool = new ContentSearch(createSession());
		const result = await tool.execute("re2-mixed", {
			pattern: "(?i)NEEDLE",
			path: `${path.join(tmpDir, "local.txt")}; virtual://doc.md`,
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		});
		expect((await glob("local:/notes")).text).toContain("plan.md");
		expect((await grep("needle", "local:/notes/plan.md")).text).toContain("beta needle line");
		const ranged = (await grep("needle", "local:/notes.md:2-2")).text;
		expect(ranged).toContain("second needle");
		expect(ranged).not.toContain("first needle");
	});

	it("greps a local:// directory, naming hits by URL with anchors on the backing file", async () => {
		await writeFiles(localRoot, { "notes/a b.md": "alpha\nbeta needle\n", "notes/c.txt": "no match\n" });
		const { text, details } = await grep("needle", "local://notes", createSession({ hasEditTool: true }));
		// Raw entry names come back percent-encoded, exactly as `read` accepts them.
		expect(details?.files).toEqual(["local://notes/a%20b.md"]);
		expect(text).toMatch(/local:\/\/notes\/a%20b\.md#[0-9A-F]{4}/);
		expect(text).toMatch(/^\*\d+:.*beta needle/m);
	});

	it("searches a local:// directory listed beside a `!glob` exclusion", async () => {
		await writeFiles(localRoot, { "notes/a.md": "kept needle\n", "notes/a.test.md": "excluded needle\n" });
		expect((await grep("needle", "local://notes;!*.test.md")).details?.files).toEqual(["local://notes/a.md"]);
	});

	it("runs ast_grep over a local:// file", async () => {
		await writeFiles(localRoot, { "util.ts": "export function greet() {\n\treturn 1;\n}\n" });
		const result = await new AstGrepTool(createSession()).execute("ast-local", {
			pat: "function $NAME() { $$$BODY }",
			path: "local://util.ts",
		});
		expect(result.details?.files).toEqual(["local://util.ts"]);
		expect(getResultText(result)).toContain("function greet()");
	});

	it("expands a glob in the first local:// segment for find and search", async () => {
		await writeFiles(localRoot, { "draft-plan.md": "gamma needle\n", "notes.txt": "gamma needle\n" });
		for (const { text } of [await glob("local://*.md"), await grep("needle", "local://*.md")]) {
			expect(text).toContain("draft-plan.md");
			expect(text).not.toContain("notes.txt");
		}
	});

	it("read local://<name>:<sel> honors URL selector even when a sibling literal `<name>:<sel>` file exists (issue #4618)", async () => {
		await writeFiles(localRoot, {
			"notes.md": `${Array.from({ length: 10 }, (_, i) => `url-target line ${i + 1}`).join("\n")}\n`,
			"notes.md:1-2": "sibling literal shadow\n",
		});
		const session = createSession({ hasEditTool: true });
		cfgReadSummarizeEnabled.set(session.settings, false);
		const text = getResultText(await new ReadTool(session).execute("read", { path: "local://notes.md:1-2" }));
		expect(text).toContain("url-target line 1");
		expect(text).toContain("url-target line 2");
		expect(text).not.toContain("sibling literal shadow");
	});

	it("reports 'No more results' instead of 'No matches found' when skip is past the end", async () => {
<<<<<<< HEAD
		await writeFiles(tmpDir, { "a.txt": "needle in a\n", "b.txt": "needle in b\n" });
		const result = await new GrepTool(createSession()).execute("skip", { pattern: "needle", path: ".", skip: 5 });
=======
		await Bun.write(path.join(tmpDir, "a.txt"), "needle in a\n");
		await Bun.write(path.join(tmpDir, "b.txt"), "needle in b\n");

		const session = createSession();
		const tool = new ContentSearch(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			path: ".",
			skip: 5,
		});

>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		const text = getResultText(result);
		expect(text).toContain("No more results");
		expect(text).toContain("2 files total");
		expect(text).not.toContain("No matches found");
	});

	it("refuses to search a directory listing that has no backing local path", async () => {
		// A directory resource with no sourcePath (e.g. a remote ssh:// listing) must
		// not be grepped — its listing text is not the directory's contents.
		InternalUrlRouter.instance().register({
			scheme: "dirstub",
			spec: { backing: "virtual", selectors: "none", immutable: true },
			async resolve(url: InternalUrl): Promise<InternalResource> {
				return { url: url.href, content: "sub/\nfile.txt", contentType: "text/plain", isDirectory: true };
			},
		});
<<<<<<< HEAD
=======
		const tool = new ContentSearch(createSession());
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		// Unix natives surface the real errno text; elsewhere the provider message rides along.
		await expect(grep("x", "dirstub://host/dir")).rejects.toThrow(
			/dirstub:\/\/host\/dir(: Operation not supported| lists only through the read tool)/,
		);
	});

	it("rejects an ssh:// directory in search without draining a remote listing", async () => {
		noSshCapabilities();
		vi.spyOn(sshFileTransfer, "readRemoteFile").mockRejectedValue(new Error("Is a directory"));
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("directory");
		// Unreadable directories still fail; their rendered listing text must never become a searchable document.
		const listSpy = vi.spyOn(sshFileTransfer, "listRemoteDir").mockRejectedValue(new Error("Permission denied"));
<<<<<<< HEAD
		await expect(grep("x", "ssh://h/etc")).rejects.toThrow(/Permission denied|Input\/output error/i);
=======
		const tool = new ContentSearch(createSession());
		await expect(tool.execute("ssh-dir-search", { pattern: "x", path: "ssh://h/etc" })).rejects.toThrow(
			/Permission denied|Input\/output error/i,
		);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(listSpy).toHaveBeenCalledTimes(1);
	});

	it("searches an IPv6 ssh:// file instead of rejecting the brackets as a glob", async () => {
		noSshCapabilities();
		vi.spyOn(sshFileTransfer, "statRemotePath").mockResolvedValue("file");
		vi.spyOn(sshFileTransfer, "readRemoteFile").mockResolvedValue({
			bytes: new TextEncoder().encode("needle here\n"),
			truncated: false,
		});
<<<<<<< HEAD
		expect((await grep("needle", "ssh://[::1]/etc/hosts")).text).toContain("needle");
=======
		const tool = new ContentSearch(createSession());
		const result = await tool.execute("ssh-ipv6", { pattern: "needle", path: "ssh://[::1]/etc/hosts" });
		expect(getResultText(result)).toContain("needle");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});
});
