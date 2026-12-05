import { describe, expect, it } from "bun:test";
import { listAllSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

/** A sessions root that does not exist on disk: every row the listing finds must come from the store. */
const SESSIONS_ROOT = "/sessions/absent-on-this-machine";
const SESSION_ID = "11111111-2222-3333-4444-555555555555";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const sessionFile = (id: string) => `${SESSIONS_ROOT}/--projects-a--/2026-01-01T00-00-00-000Z_${id}.jsonl`;
const sessionBody = (id: string) =>
	line({
		type: "session",
		version: 3,
		id,
		cwd: "/projects/a",
		title: "Stored session",
		timestamp: new Date().toISOString(),
	}) +
	line({
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: { role: "user", content: "hello from the store" },
	});

describe("picker listing reads sessions from the declared store", () => {
	it("lists a store's own rows across its buckets, with nothing on local disk", async () => {
		const storage = await SqlSessionStorage.create({ client: new SQL("sqlite::memory:") });
		const file = sessionFile(SESSION_ID);
		storage.writeTextSync(file, sessionBody(SESSION_ID));
		await storage.drain();

		const listing = await listAllSessionsForPicker(storage, new Set(), SESSIONS_ROOT);
		const rows = await listing.complete;

		expect(rows.map(row => row.id)).toContain(SESSION_ID);
		expect(rows.map(row => row.path)).toContain(file);
	});
});
