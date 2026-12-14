import { expect, it } from "bun:test";
import { SQL } from "bun";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

it("persists two rapid entries while a fresh SQL publish is unconfirmed without reporting a conflict", async () => {
	const sql = new SQL("sqlite::memory:");
	const publishStarted = Promise.withResolvers<void>();
	const allowPublish = Promise.withResolvers<void>();
	let holdPublish = true;
	const execute = async (executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) => {
		if (holdPublish && query.startsWith("INSERT INTO omp_session_files")) {
			holdPublish = false;
			publishStarted.resolve();
			await allowPublish.promise;
		}
		return executor.unsafe(query, values);
	};
	const client: SqlSessionStorageClient = {
		options: sql.options,
		unsafe: (query, values) => execute(sql, query, values),
		transaction: callback =>
			sql.transaction(tx => callback({ unsafe: (query, values) => execute(tx, query, values) })),
	};
	const storage = await SqlSessionStorage.create({ client });
	const manager = SessionManager.create("/cwd", "/sessions/rapid", storage);
	const errors: Error[] = [];
	manager.onPersistenceError(error => errors.push(error));
	try {
		manager.appendMessage(createAssistantMessage("first SQL turn"));
		await publishStarted.promise;
		expect(manager.captureState().expectedDiskSize).toBeNull();
		manager.appendMessage({ role: "user", content: "second SQL turn", timestamp: Date.now() });
		expect(errors).toEqual([]);
		expect(() => manager.flushSync()).not.toThrow();
		allowPublish.resolve();
		await manager.close();
		const body = await storage.readText(manager.getSessionFile()!);
		expect(body).toContain("first SQL turn");
		expect(body).toContain("second SQL turn");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
	} finally {
		allowPublish.resolve();
		await manager.close().catch(() => undefined);
		await sql.close();
	}
});

it.each(["indexed", "remote"] as const)(
	"recovers a fresh %s SQL collision without losing either journal",
	async location => {
		const sql = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client: sql });
		const manager = SessionManager.create("/cwd", "/sessions/collision", storage);
		const originalPath = manager.getSessionFile()!;
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "foreign", timestamp: new Date().toISOString(), cwd: "/cwd" })}\n`;
		if (location === "indexed") {
			storage.writeTextSync(originalPath, foreign);
			await storage.drain();
		} else {
			// A second process publishes after our index loaded, before our first write reaches SQL.
			const peer = await SqlSessionStorage.create({ client: sql });
			peer.writeTextSync(originalPath, foreign);
			await peer.drain();
		}
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		try {
			manager.appendMessage(createAssistantMessage("collision survivor"));
			await manager.flush();
			await manager.close();
			expect(errors.filter(error => error instanceof SessionWriteConflictError)).toEqual([]);
			expect(manager.getSessionFile()).not.toBe(originalPath);
			const reader = await SqlSessionStorage.create({ client: sql });
			expect(await reader.readText(originalPath)).toBe(foreign);
			expect(await storage.readText(manager.getSessionFile()!)).toContain("collision survivor");
		} finally {
			await manager.close().catch(() => undefined);
			await sql.close();
		}
	},
);
