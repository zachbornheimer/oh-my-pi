import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type DeclaredSessionStore, declareSessionStore } from "./declared-session-store";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");

function assistantReply(): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text: "Done: flag shipped." }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** `--resume <text>` when the text is not an id: titles first, then what the user typed, all read from the store. */
describe("createSessionManager --resume <text> over SQL storage", () => {
	const stubSettings = { get: () => undefined } as unknown as Settings;
	let root: string;
	let dbFile: string;
	let sessionDir: string;
	let declared: DeclaredSessionStore;
	let warned: string;
	let other: string;

	function resumeArgs(resume: string): Args {
		return {
			resume,
			sessionDir,
			messages: [],
			fileArgs: [],
			unknownFlags: new Map(),
			unrecognizedFlags: [],
			invalidFlagValues: [],
		};
	}

	async function seed(storage: SqlSessionStorage, title: string, prompts: string[]): Promise<string> {
		const manager = SessionManager.create(root, sessionDir, storage);
		for (const prompt of prompts) {
			manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
			manager.appendMessage(assistantReply());
			await manager.flush();
			await storage.drain();
		}
		await manager.setSessionName(title, "user");
		await manager.flush();
		await storage.drain();
		const file = manager.getSessionFile() as string;
		await manager.close();
		return file;
	}

	async function resumed(text: string): Promise<string | undefined> {
		declared.resolveAfresh();
		const opened = await createSessionManager(resumeArgs(text), "/work/elsewhere", stubSettings);
		const file = opened?.getSessionFile();
		await opened?.close();
		return file;
	}

	beforeEach(async () => {
		root = path.join(os.tmpdir(), `resume-prompt-${Snowflake.next()}`);
		dbFile = path.join(root, "sessions.sqlite");
		sessionDir = path.resolve(root, "sessions");
		mkdirSync(root, { recursive: true });
		const client = new SQL(`sqlite://${dbFile}`);
		const storage = await SqlSessionStorage.create({ client });
		await seed(storage, "MISE: Fix", ["An older job with a shorter title"]);
		warned = await seed(storage, "\u{F03D4} MISE: Autoinstall missing versions", [
			'Sometimes i get something like mise WARN missing "program@version" on cd',
			"Now make the watchdog clean its stale lock too",
		]);
		other = await seed(storage, "TERN: Investigate performance", ["Why is Tern slow?"]);
		await client.end();
		declared = declareSessionStore(dbFile);
	});

	afterEach(() => {
		declared.restore();
	});

	it("resumes the newest of equally good titles, ignoring the icon a title starts with", async () => {
		expect(await resumed("MISE")).toBe(warned);
		expect(await resumed("TERN: Inv")).toBe(other);
	});

	it("resumes the session whose first prompt starts with the text, quotes included", async () => {
		expect(await resumed('Sometimes i get something like mise WARN missing "program')).toBe(warned);
	});

	it("resumes the session where a later prompt contains the text", async () => {
		expect(await resumed("watchdog clean its stale lock")).toBe(warned);
	});

	it("never searches prompts for a full id or a session file that does not exist", async () => {
		const id = "0199f3c2-7a1e-7000-8000-1234567890ab";
		const gone = path.join(sessionDir, "gone.jsonl");
		const client = new SQL(`sqlite://${dbFile}`);
		const storage = await SqlSessionStorage.create({ client });
		await seed(storage, "WHY: Investigate", [`why did ${id} crash?`, `and what wrote ${gone}?`]);
		await client.end();
		await expect(resumed(id)).rejects.toThrow("not found");
		await expect(resumed(gone)).rejects.toThrow("not found");
	});

	it("--restore never picks a session by what was typed in it", async () => {
		declared.resolveAfresh();
		const args = { ...resumeArgs("watchdog clean its stale lock"), restore: true };
		await expect(createSessionManager(args, "/work/elsewhere", stubSettings)).rejects.toThrow("not found");
	});

	it("finds a session started with a /skill: command by its arguments", async () => {
		const client = new SQL(`sqlite://${dbFile}`);
		const storage = await SqlSessionStorage.create({ client });
		const manager = SessionManager.create(root, sessionDir, storage);
		manager.appendCustomMessageEntry(
			"skill-prompt",
			"expanded SKILL.md body",
			true,
			{ name: "review", args: "check the auth flow" },
			"user",
		);
		manager.appendMessage(assistantReply());
		await manager.flush();
		await storage.drain();
		const file = manager.getSessionFile() as string;
		await manager.close();
		await client.end();
		expect(await resumed("check the auth flow")).toBe(file);
		await expect(resumed("expanded SKILL.md")).rejects.toThrow("not found");
	});

	it("does not match what only the assistant said", async () => {
		await expect(resumed("flag shipped")).rejects.toThrow("not found");
	});

	it("finds a prompt kept in a legacy whole-content row", async () => {
		const file = path.join(sessionDir, "2026-06-01T00-00-00-000Z_0a0a0a0a-1111-7222-8333-444455556666.jsonl");
		const content = [
			{
				type: "session",
				version: 3,
				id: "0a0a0a0a-1111-7222-8333-444455556666",
				timestamp: "2026-06-01",
				cwd: root,
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-06-01",
				message: { role: "user", content: "Recover the legacy billing export", timestamp: 1 },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		const client = new SQL(`sqlite://${dbFile}`);
		await client`INSERT INTO omp_session_files (path, content, mtime_ms, byte_len) VALUES (${file}, ${content}, ${Date.now()}, 0)`;
		await client.end();
		expect(await resumed("legacy billing export")).toBe(file);
	});

	it("--details by id reads the store, not a file on disk", async () => {
		using home = TempDir.createSync("@omp-details-home-");
		const id = path.basename(warned, ".jsonl").split("_")[1];
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"--no-title",
				"--no-lsp",
				"--no-extensions",
				"--session-dir",
				sessionDir,
				"--resume",
				id,
				"--details",
			],
			{
				cwd: root,
				env: {
					PATH: Bun.env.PATH,
					HOME: home.path(),
					TMPDIR: Bun.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
					SESSIONS_DB_URL: `sqlite://${dbFile}`,
				},
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		expect(err).not.toContain("ENOENT");
		expect(code).toBe(0);
		expect(out).toContain("MISE: Autoinstall missing versions");
		expect(out).toContain("2 prompts, 2 replies");
	}, 60_000);
});
