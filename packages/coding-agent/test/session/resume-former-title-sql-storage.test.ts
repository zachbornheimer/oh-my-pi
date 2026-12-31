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
import { Snowflake } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type DeclaredSessionStore, declareSessionStore } from "./declared-session-store";

function assistantReply(): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text: "Done." }],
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
/** A renamed session still opens by a name it used to have, ahead of any search through what was typed. */
describe("createSessionManager --resume <former title> over SQL storage", () => {
	const stubSettings = { get: () => undefined } as unknown as Settings;
	let root: string;
	let sessionDir: string;
	let declared: DeclaredSessionStore;
	let renamed: string;
	let current: string;
	let quoting: string;

	async function seed(storage: SqlSessionStorage, titles: string[], prompt: string): Promise<string> {
		const manager = SessionManager.create(root, sessionDir, storage);
		manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
		// A session reaches the store only once it has a reply.
		manager.appendMessage(assistantReply());
		await manager.flush();
		for (const title of titles) await manager.setSessionName(title, "user");
		await manager.flush();
		await storage.drain();
		const file = manager.getSessionFile() as string;
		await manager.close();
		return file;
	}

	async function resumed(text: string): Promise<string | undefined> {
		declared.resolveAfresh();
		const args: Args = {
			resume: text,
			sessionDir,
			messages: [],
			fileArgs: [],
			unknownFlags: new Map(),
			unrecognizedFlags: [],
			invalidFlagValues: [],
		};
		const opened = await createSessionManager(args, "/work/elsewhere", stubSettings);
		const file = opened?.getSessionFile();
		await opened?.close();
		return file;
	}

	beforeEach(async () => {
		root = path.join(os.tmpdir(), `resume-former-title-${Snowflake.next()}`);
		const dbFile = path.join(root, "sessions.sqlite");
		sessionDir = path.resolve(root, "sessions");
		mkdirSync(root, { recursive: true });
		const client = new SQL(`sqlite://${dbFile}`);
		const storage = await SqlSessionStorage.create({ client });
		renamed = await seed(
			storage,
			["\u{F070B} ADMIN: Secure WordPress admin and audit server", "ADMIN: Enable passkeys"],
			"Lock down the site",
		);
		current = await seed(storage, ["TERN: Investigate performance"], "Why is Tern slow?");
		await seed(storage, ["OLD: Investigate performance", "DONE: Archived"], "An earlier look");
		quoting = await seed(storage, ["MISC: Notes"], "what happened to ADMIN: Secure WordPress admin and audit server");
		await client.end();
		declared = declareSessionStore(dbFile);
	});

	afterEach(() => {
		declared.restore();
	});

	it("opens the renamed session, not a newer one whose prompt quotes the old name", async () => {
		expect(await resumed("ADMIN: Secure WordPress admin and audit server")).toBe(renamed);
		expect(renamed).not.toBe(quoting);
	});

	it("prefers a session that has the name now over one that used to", async () => {
		expect(await resumed("Investigate performance")).toBe(current);
	});
});
