import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resetSessionStorageForTesting } from "@oh-my-pi/pi-coding-agent/session/session-storage-env";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

/**
 * With `SESSIONS_DB_URL` set, sessions live in SQL rows, not in files under the sessions directory.
 * A partial title must still find and open one: id and title resolution read the same storage the
 * session was written to, not the local directory.
 */
describe("createSessionManager --resume <partial title> over SQL storage", () => {
	const stubSettings = { get: () => undefined } as unknown as Settings;
	let dbFile: string;
	let sessionDir: string;
	let savedUrl: string | undefined;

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

	beforeEach(() => {
		const root = path.join(os.tmpdir(), `resume-sql-${Snowflake.next()}`);
		dbFile = path.join(root, "sessions.sqlite");
		sessionDir = path.resolve(root, "sessions");
		savedUrl = process.env.SESSIONS_DB_URL;
	});

	afterEach(() => {
		if (savedUrl === undefined) delete process.env.SESSIONS_DB_URL;
		else process.env.SESSIONS_DB_URL = savedUrl;
		resetSessionStorageForTesting();
	});

	it("opens the SQL-stored session whose title starts with the text", async () => {
		mkdirSync(path.dirname(dbFile), { recursive: true });
		const url = `sqlite://${dbFile}`;
		const client = new SQL(url);
		const storage = await SqlSessionStorage.create({ client });

		const manager = SessionManager.create("/work/here", sessionDir, storage);
		manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await manager.setSessionName("AGENTS: Untangle ~/.agents symlink via mise dot", "user");
		await manager.flush();
		await storage.drain();
		const wanted = manager.getSessionFile() as string;
		await manager.close();
		await client.end();

		process.env.SESSIONS_DB_URL = url;
		resetSessionStorageForTesting();
		const opened = await createSessionManager(
			resumeArgs("AGENTS: Untangle ~/.agents symlink via"),
			"/work/elsewhere",
			stubSettings,
		);

		expect(opened?.getSessionFile()).toBe(wanted);
	});
});
