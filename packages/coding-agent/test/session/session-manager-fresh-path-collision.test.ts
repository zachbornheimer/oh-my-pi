/**
 * ZYS-13205: a fresh session's first publish can meet bytes another writer
 * already put at the path it minted. The precondition then fails as
 * `expected missing, found N bytes`, and before the fix that single conflict
 * latched `#diskFailure` for the rest of the process: every later append
 * failed against the same error and the worker never persisted a turn.
 *
 * The manager must treat that collision like any other write conflict:
 * recover (adopt this session's journal, or move to a sibling and leave the
 * foreign file alone) and keep persisting.
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("SessionManager fresh-path publish collision", () => {
	it("moves to a sibling and keeps persisting instead of latching the disk failure", () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions/fresh-collision", storage);
		const collidedPath = manager.getSessionFile();
		if (!collidedPath) throw new Error("expected a session file");

		// A second writer publishes a whole other session at the path this
		// manager minted, before the manager's own first publish.
		const other = SessionManager.create("/cwd", "/sessions/fresh-collision", storage);
		other.appendMessage(assistantMessage("OTHER SESSION"));
		const otherPath = other.getSessionFile();
		if (!otherPath) throw new Error("expected the other session file");
		const foreignBody = storage.readTextSync(otherPath);
		storage.writeTextSync(collidedPath, foreignBody, { expectedSize: null });

		// The manager's first publish meets the foreign bytes.
		manager.appendMessage(assistantMessage("WORKER TURN"));

		// It left the foreign transcript untouched and continued in a sibling
		// whose id parses as a continuation of the minted session.
		expect(manager.getSessionFile()).not.toBe(collidedPath);
		expect(storage.readTextSync(collidedPath)).toBe(foreignBody);
		const siblingBody = storage.readTextSync(manager.getSessionFile()!);
		expect(siblingBody).toContain("WORKER TURN");
		expect(siblingBody).toContain('"continuationOf"');

		// The conflict is not latched: the next entry persists through the
		// ordinary append path.
		manager.appendMessage(assistantMessage("SECOND TURN"));
		const finalBody = storage.readTextSync(manager.getSessionFile()!);
		expect(finalBody).toContain("WORKER TURN");
		expect(finalBody).toContain("SECOND TURN");
	});

	it("keeps two sequential healthy writes on the minted path", () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions/fresh-collision", storage);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		manager.appendMessage(assistantMessage("FIRST TURN"));
		manager.appendMessage(assistantMessage("SECOND TURN"));

		expect(manager.getSessionFile()).toBe(sessionFile);
		const body = storage.readTextSync(sessionFile);
		expect(body).toContain("FIRST TURN");
		expect(body).toContain("SECOND TURN");
	});
});
