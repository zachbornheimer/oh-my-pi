/**
 * A SQL session store is shared by machines whose home directories differ: a
 * macOS client keys its rows under `/Users/<name>/...`, a Linux client's own
 * sessions root is `/home/<name>/...`. Cross-project lookups must reach both.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { listAllSessionsForPicker, resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const foreignRoot = path.join("/Users/alice", path.relative(os.homedir(), getSessionsDir()));
const foreignPath = path.join(foreignRoot, "-Users-alice-proj", "2025-01-01T00-00-00-000Z_macsess1234.jsonl");
const transcript = `${[
	{ type: "session", id: "macsess1234", timestamp: "2025-01-01T00:00:00Z", cwd: "/Users/alice/proj" },
	{
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2025-01-01T00:00:01Z",
		message: { role: "user", content: "hello from mac", timestamp: 1 },
	},
	{
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp: "2025-01-01T00:00:02Z",
		message: { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
	},
]
	.map(entry => JSON.stringify(entry))
	.join("\n")}\n`;

let clients: SQL[] = [];
afterEach(async () => {
	await Promise.all(clients.map(client => client.end()));
	clients = [];
});

async function storageWithForeignRow(): Promise<SqlSessionStorage> {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	const storage = await SqlSessionStorage.create({ client });
	await storage.writeText(foreignPath, transcript);
	return storage;
}

describe("SQL session rows keyed under another machine's home", () => {
	it("resumes by ID a session stored under a different home prefix", async () => {
		const storage = await storageWithForeignRow();
		const match = await resolveResumableSession("macsess1234", "/home/bob/proj", undefined, storage);
		expect(match?.session.id).toBe("macsess1234");
		expect(match?.session.path).toBe(foreignPath);
		expect(match?.scope).toBe("global");
	});

	it("lists that session in the all-projects picker", async () => {
		const storage = await storageWithForeignRow();
		const listing = await listAllSessionsForPicker(storage, new Set());
		expect(listing.sessions.map(session => session.id)).toContain("macsess1234");
	});
});
