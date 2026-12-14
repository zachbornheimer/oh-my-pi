/**
 * `/btw` calls `SessionManager.ensureOnDisk()` before it saves its topic. A transcript rewind has just branched the
 * session onto a new file, and an indexed backend (the Neon-backed store) only queued that file's first publish.
 */

import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const unused = async (): Promise<never> => {
	throw new Error("not exercised by these tests");
};

/** In-memory backend whose publish stays on the wire until `release()`, like a slow remote store. */
class SlowBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	#gate: PromiseWithResolvers<void> | undefined;

	hold(): void {
		this.#gate = Promise.withResolvers<void>();
	}
	release(): void {
		this.#gate?.resolve();
		this.#gate = undefined;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	readSlices = unused;
	async append(path: string, line: string): Promise<void> {
		await this.#gate?.promise;
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _t?: unknown, expectedSize?: number | null) {
		await this.#gate?.promise;
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : byteLength(current);
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
	}
	updateSessionTitle = unused;
	truncate = unused;
	remove = unused;
	move = unused;
}

describe("SessionManager.ensureOnDisk right after a branch on an indexed backend", () => {
	it.each(["nothing", "an entry"] as const)(
		"settles on the branched file whose first publish is still queued, with %s appended meanwhile",
		async raced => {
			const backend = new SlowBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			manager.appendMessage({ role: "user", content: "First prompt", timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("First answer"));
			// The assistant message created the file; let its publish confirm before the session goes on.
			await manager.flush();
			await storage.drain();
			manager.appendMessage({ role: "user", content: "Second prompt", timestamp: Date.now() + 1 });
			manager.appendMessage(createAssistantMessage("Second answer"));
			await manager.flush();
			await storage.drain();
			const source = manager.getSessionFile();

			// A rewind to the second prompt keeps the path up to the first answer.
			const keepThrough = manager.getBranch().find(e => e.type === "message" && e.message.role === "assistant")!;
			backend.hold();
			const branched = manager.createBranchedSession(keepThrough.id, { trigger: "rewind" });
			expect(branched).toBeDefined();
			expect(branched).not.toBe(source);

			// A tool call starting in the branched session records an entry before the first publish confirms.
			if (raced === "an entry") manager.appendCustomEntry("probe", { ok: true });

			// What `/btw` does next: it must not fail while the branch's first publish is in flight.
			const ensured = manager.ensureOnDisk();
			backend.release();
			await ensured;
			await manager.flush();
			await storage.drain();

			const body = backend.files.get(branched!) ?? "";
			expect(body).toContain("First answer");
			if (raced === "an entry") expect(body).toContain("probe");
			await manager.close();
		},
	);
});
