/**
 * Dispose (`seal()` then `close()`) preserves entries recorded while the first indexed publish
 * awaits confirmation. Shutdown must neither report our queued body as a peer conflict nor
 * lose the exit record that has not reached the backing store when the session is sealed.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistantMessage, sonnet } from "../helpers/agent-session-9";

/** Empty-at-start backend enforcing `expectedSize` the way SQL/Redis backends do. */
class ExpectedSizeConflictBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string): Promise<[string, string]> {
		return [this.files.get(path) ?? "", ""];
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(
		...[path, content, , , expectedSize]: Parameters<SessionStorageBackend["writeFull"]>
	): Promise<void> {
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(): Promise<void> {
		throw new Error("unexpected move");
	}
}

const message = (text: string) => assistantMessage(sonnet(), [{ type: "text", text }]);

/** Persists the final turn, then records and seals the exit before the first publish confirms. */
async function createSealedManagerWithPendingExitRecord() {
	const backend = new ExpectedSizeConflictBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	manager.appendMessage(message("FINAL MESSAGE"));
	manager.appendCustomEntry("session_exit", { reason: "dispose" });
	manager.flushSync();
	manager.seal();
	return { backend, manager };
}

describe("SessionManager seal()+close() preserves entries during a deferred publish", () => {
	it("dispose's seal-then-close still lands the final message and the exit record", async () => {
		const { backend, manager } = await createSealedManagerWithPendingExitRecord();
		await manager.close();

		const persistedTranscript = backend.files.get(manager.getSessionFile()!) ?? "";
		expect(persistedTranscript).toContain("FINAL MESSAGE");
		expect(persistedTranscript).toContain("session_exit");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(persistedTranscript, "utf8"));
	});

	it("still throws when the retried rewrite itself cannot reach the backend", async () => {
		const { backend, manager } = await createSealedManagerWithPendingExitRecord();
		backend.writeFull = (): Promise<void> => {
			throw new Error("connection reset");
		};
		await expect(manager.close()).rejects.toThrow();
	});

	it("close()'s terminal rewrite tolerates an ack-lost write that landed durably anyway", async () => {
		// Memory storage has no readback of its own, so the ack-loss tolerance is SessionManager's.
		const storage = new (class extends MemorySessionStorage {
			readonly defersSyncPublish = true;
		})();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(message("FINAL MESSAGE"));
		manager.appendCustomEntry("session_exit", { reason: "dispose" });

		// Latch `#diskFailure` via an unresolvable outage (write fails, readback is stale).
		const { readText } = storage;
		storage.writeTextAtomic = async () => {
			throw new Error("transient backend outage");
		};
		storage.readText = async () => "stale content that does not match";
		await expect(manager.recoverPersistenceFromCurrentState()).rejects.toThrow();
		storage.readText = readText;

		// close()'s retry lands, but its acknowledgment is lost once.
		let ackLost = true;
		storage.writeTextAtomic = async (path, content) => {
			storage.writeTextSync(path, content);
			if (ackLost) {
				ackLost = false;
				throw new Error("connection reset after commit");
			}
		};

		manager.seal();
		await manager.close();
		const persistedTranscript = await storage.readText(manager.getSessionFile()!);
		expect(persistedTranscript).toContain("FINAL MESSAGE");
		expect(persistedTranscript).toContain("session_exit");
	});
});
