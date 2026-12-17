import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HistoryMentions } from "../../src/autocomplete/mentions/sources/sessions";
import { runGcCommand } from "../../src/cli/gc-cli";
import { compressFilesInPlace } from "../../src/cli/gc-compress";
import { planStrip } from "../../src/cli/gc-strip";
import { CollabGuestLink } from "../../src/collab/guest";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { guestContext, hostContext, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";
import { SessionProtocolHandler } from "../../src/internal-urls/session-protocol";
import type { InternalUrl } from "../../src/internal-urls/types";
import { SessionManager } from "../../src/session/session-manager";
import type { SessionStorage } from "../../src/session/session-storage";
import {
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	resolveSessionStorage,
	setSessionStorageForTesting,
} from "../../src/session/session-storage-env";

let dir: string;
let originalUrl: string | undefined;
let pinned: SessionStorage | undefined;
let restoreDirs: () => void;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "neon-only-production-"));
	restoreDirs = __saveDirsForTests();
	setAgentDir(dir);
	originalUrl = process.env.SESSIONS_DB_URL;
	try {
		pinned = requireResolvedSessionStorage();
	} catch {
		pinned = undefined;
	}
	delete process.env.SESSIONS_DB_URL;
	resetSessionStorageForTesting();
});

afterEach(async () => {
	restoreDirs();
	if (originalUrl === undefined) delete process.env.SESSIONS_DB_URL;
	else process.env.SESSIONS_DB_URL = originalUrl;
	resetSessionStorageForTesting();
	if (pinned) setSessionStorageForTesting(pinned);
	await fs.rm(dir, { recursive: true, force: true });
});

async function expectNoTranscript(): Promise<void> {
	expect(await Array.fromAsync(new Bun.Glob("**/*.jsonl").scan({ cwd: dir, dot: true }))).toEqual([]);
}

test("session URL reads and completions reject an undeclared store", async () => {
	const handler = new SessionProtocolHandler();
	const url = { href: "session://", rawHost: "", hostname: "", searchParams: new URLSearchParams() } as InternalUrl;
	await expect(handler.resolve(url, { cwd: dir })).rejects.toThrow("SESSIONS_DB_URL");
	await expect(handler.complete("", { cwd: dir })).rejects.toThrow("SESSIONS_DB_URL");
	await expectNoTranscript();
});

test("session mention refresh rejects an undeclared store", async () => {
	const mentions = new HistoryMentions({ getCwd: () => dir });
	await expect(
		mentions.queryAsync(
			{ trigger: "@", prefix: "@chat:", query: "", rawBody: "chat:", syntaxLock: "chat" },
			new AbortController().signal,
			new Set<string>(),
		),
	).rejects.toThrow("SESSIONS_DB_URL");
	await expectNoTranscript();
});

test("garbage collection refuses an undeclared store before mutations", async () => {
	await expect(runGcCommand({ flags: { agentDir: dir, apply: true } })).rejects.toThrow("SESSIONS_DB_URL");
	await expectNoTranscript();
});

test("synchronous persistent session creation never defaults to local files", async () => {
	expect(() => SessionManager.create(dir, dir)).toThrow("SESSIONS_DB_URL");
	await expectNoTranscript();
});

test("explicit SQLite sessions persist through the resolved store, not JSONL files", async () => {
	process.env.SESSIONS_DB_URL = "sqlite::memory:";
	const storage = await resolveSessionStorage();
	const file = SessionManager.createEmptySessionFile(dir, storage);
	await storage.drain();
	expect(await storage.exists(file)).toBe(true);
	await expectNoTranscript();
});

test("collab join rejects an undeclared store without writing a replica", async () => {
	const ctx = guestContext();
	const guest = new CollabGuestLink(ctx);
	installInMemoryRelay();
	try {
		const host = await startHost(hostContext());
		await expect(guest.join(host.link)).rejects.toThrow("SESSIONS_DB_URL");
		expect(ctx.collabGuest).toBeUndefined();
		await expectNoTranscript();
	} finally {
		await guest.leave("test cleanup");
		await runDeferred();
		uninstallInMemoryRelay();
	}
});

test("live SQL sessions and collab replicas never write local transcripts", async () => {
	process.env.SESSIONS_DB_URL = "sqlite::memory:";
	const storage = await resolveSessionStorage();
	const manager = SessionManager.create(dir, path.join(dir, "sessions"), storage);
	manager.appendMessage(assistant("live SQL session"));
	await manager.flush();
	await storage.drain();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected persistent session path");
	const before = await storage.readText(file);
	expect(await planStrip(file, Number.POSITIVE_INFINITY)).toBeUndefined();
	expect(
		await compressFilesInPlace(
			[{ path: file, bytes: 100, allocated: 100, mtimeMs: 0, mtimeNs: 0n, ino: 0n }],
			"ntfs",
			new Set([file]),
		),
	).toEqual({ compressed: 0, allocatedAfter: 0, errors: [] });
	await runGcCommand({ flags: { agentDir: dir, apply: true, strip: true, compress: true } });
	expect(await storage.readText(file)).toBe(before);
	await expectNoTranscript();

	installInMemoryRelay();
	const ctx = guestContext({ sessionManager: manager });
	let replica: string | undefined;
	ctx.session.switchSession = async target => {
		replica = target;
		return true;
	};
	const guest = new CollabGuestLink(ctx);
	try {
		const host = await startHost(
			hostContext(
				{},
				{
					header: { type: "session", id: "neon-host", timestamp: new Date().toISOString(), cwd: dir },
					entries: [],
				},
			),
		);
		await guest.join(host.link);
		if (!replica) throw new Error("Expected collab replica activation");
		expect(await storage.readText(replica)).toContain('"parentSession":"neon-host"');
		expect(await Bun.file(replica).exists()).toBe(false);
		await expectNoTranscript();
	} finally {
		await guest.leave("test cleanup");
		await runDeferred();
		uninstallInMemoryRelay();
		await manager.close();
	}
});

test("production sources cannot construct a local transcript store", async () => {
	const root = path.resolve(import.meta.dir, "../../src");
	const violations: string[] = [];
	for await (const file of new Bun.Glob("**/*.ts").scan(root)) {
		if (file.endsWith(".test.ts") || file === "session/session-storage.ts") continue;
		if (/new\s+FileSessionStorage\s*\(/.test(await Bun.file(path.join(root, file)).text())) violations.push(file);
	}
	expect(violations.sort()).toEqual([]);
});
