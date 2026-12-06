import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SQL } from "bun";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Holds the real SQL mutation before its conditional write, not a simulated conflict. */
class HeldSessionWrite implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	readonly started = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	prefix: string | undefined;
	beforeReplace: (() => Promise<void>) | undefined;

	constructor(readonly client: InstanceType<typeof SQL>) {
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]) {
		if (this.prefix && query.startsWith(this.prefix)) {
			this.prefix = undefined;
			this.started.resolve();
			return this.release.promise.then(() => this.client.unsafe(query, values));
		}
		if (this.beforeReplace && query.startsWith("UPDATE omp_session_files SET content")) {
			return this.beforeReplace().then(() => this.client.unsafe(query, values));
		}
		return this.client.unsafe(query, values);
	}

	transaction(callback: (transaction: SqlSessionStorageClient) => Promise<void>): Promise<void> {
		return this.client.transaction(transaction => callback(transaction));
	}
}

const turn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const assistant = () => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text: "first reply" }],
	api: "anthropic-messages" as const,
	provider: "anthropic",
	model: "claude-3-7-sonnet",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: Date.now(),
});

function sessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected session file key");
	return file;
}

function messages(manager: SessionManager): unknown[] {
	return manager
		.getBranch()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
}

describe("session file rewrite races on the SQL transcript path", () => {
	it("persists a terminal entry arriving before the first publish confirms without reporting a conflict", async () => {
		using dir = TempDir.createSync("@omp-session-rewrite-race-");
		const client = new SQL("sqlite::memory:");
		const held = new HeldSessionWrite(client);
		const storage = await SqlSessionStorage.create({ client: held });
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		held.prefix = "INSERT INTO omp_session_files";
		try {
			manager.appendMessage(assistant());
			await held.started.promise;
			manager.appendCustomEntry("session_exit", { reason: "completed" });
			expect(() => manager.flushSync()).not.toThrow();
			expect(manager.isSessionConfirmedOnDisk()).toBe(false);
			manager.seal();
			held.release.resolve();
			await manager.close();

			const body = await storage.readText(sessionFile(manager));
			expect(body).toContain("first reply");
			expect(body).toContain('"customType":"session_exit"');
			expect(errors).toEqual([]);
			expect(fs.existsSync(sessionFile(manager))).toBe(false);
		} finally {
			held.release.resolve();
			await manager.close().catch(() => {});
			await client.end();
		}
	});

	it("rebases a guarded rewrite onto a peer's durable entries and keeps the live branch", async () => {
		using dir = TempDir.createSync("@omp-session-peer-rewrite-");
		const client = new SQL("sqlite::memory:");
		const held = new HeldSessionWrite(client);
		const storage = await SqlSessionStorage.create({ client: held });
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		manager.appendMessage(turn("shared root"));
		await manager.ensureOnDisk();
		const file = sessionFile(manager);
		const peerStorage = await SqlSessionStorage.create({ client });
		const peer = await SessionManager.open(file, dir.path(), peerStorage, { suppressBreadcrumb: true });
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		held.prefix = "UPDATE omp_session_files SET content";
		try {
			const rewritten = manager.rewriteEntries();
			await held.started.promise;
			peer.appendMessage(turn("peer's durable side branch"));
			await peer.flush();
			held.release.resolve();
			await rewritten;
			manager.appendMessage(turn("live session continues"));
			await manager.flush();
			await manager.close();

			const reopened = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			expect(messages(reopened)).toEqual(["shared root", "live session continues"]);
			expect(await storage.readText(file)).toContain("peer's durable side branch");
			expect(errors).toEqual([]);
			expect(manager.getSessionFile()).toBe(file);
			await reopened.close();
		} finally {
			held.release.resolve();
			await manager.close().catch(() => {});
			await peer.close();
			await client.end();
		}
	});

	it("moves to a SQL sibling after bounded contention instead of retrying forever", async () => {
		using dir = TempDir.createSync("@omp-session-contested-sql-");
		const client = new SQL("sqlite::memory:");
		const held = new HeldSessionWrite(client);
		const storage = await SqlSessionStorage.create({ client: held });
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		manager.appendMessage(turn("shared root"));
		await manager.ensureOnDisk();
		const file = sessionFile(manager);
		const peerStorage = await SqlSessionStorage.create({ client });
		const peer = await SessionManager.open(file, dir.path(), peerStorage, { suppressBreadcrumb: true });
		let collisions = 0;
		held.beforeReplace = async () => {
			peer.appendMessage(turn(`racing peer turn ${++collisions}`));
			await peer.flush();
		};
		try {
			await manager.rewriteEntries();
			expect(collisions).toBe(4);
			expect(sessionFile(manager)).not.toBe(file);
			expect(await peerStorage.readText(file)).toContain("racing peer turn 4");
			manager.appendMessage(turn("live branch after contention"));
			await manager.flush();
			expect(await storage.readText(sessionFile(manager))).toContain("live branch after contention");
			expect(messages(manager)).toEqual(["shared root", "live branch after contention"]);
		} finally {
			held.beforeReplace = undefined;
			await manager.close();
			await peer.close();
			await client.end();
		}
	});
	it.each([false, true])("recovers a fresh SQL key collision with terminal seal=%s", async terminal => {
		using dir = TempDir.createSync("@omp-session-fresh-collision-");
		const client = new SQL("sqlite::memory:");
		const held = new HeldSessionWrite(client);
		const storage = await SqlSessionStorage.create({ client: held });
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const file = sessionFile(manager);
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		held.prefix = "INSERT INTO omp_session_files";
		try {
			manager.appendMessage(assistant());
			await held.started.promise;
			const peerStorage = await SqlSessionStorage.create({ client });
			const foreign = `${JSON.stringify({
				type: "session",
				version: 3,
				id: "another-session",
				timestamp: new Date().toISOString(),
				cwd: dir.path(),
			})}\n`;
			await peerStorage.writeText(file, foreign);
			manager.appendMessage(turn("tail before recovery"));
			if (terminal) manager.seal();
			held.release.resolve();
			if (!terminal) await manager.flush();
			manager.seal();
			await manager.close();

			expect(manager.getSessionFile()).not.toBe(file);
			expect(path.dirname(sessionFile(manager))).toBe(dir.path());
			expect(await peerStorage.readText(file)).toContain('"id":"another-session"');
			const body = await storage.readText(sessionFile(manager));
			expect(body).toContain("first reply");
			expect(body).toContain("tail before recovery");
			expect(errors).toEqual([]);
			expect(fs.existsSync(sessionFile(manager))).toBe(false);
		} finally {
			held.release.resolve();
			await manager.close().catch(() => {});
			await client.end();
		}
	});
});
