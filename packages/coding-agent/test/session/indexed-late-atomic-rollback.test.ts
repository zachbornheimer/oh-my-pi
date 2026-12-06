/** A rejected atomic write must not roll the index back over a queued replacement. */

import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => {
		resolve = r;
	});
	return { promise, resolve };
}

/** Holds one rejected publication while a replacement queues behind it. */
class GatedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	failWrites = 0;
	readonly failedWriteStarted = deferred();
	readonly releaseFailedWrite = deferred();

	async init(): Promise<void> {}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [...this.files].map(([path, content]) => ({
			path,
			size: Buffer.byteLength(content, "utf8"),
			mtimeMs: 0,
		}));
	}

	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const bytes = Buffer.from(this.files.get(path) ?? "", "utf8");
		return [
			bytes.subarray(0, prefixBytes).toString("utf8"),
			suffixBytes > 0 ? bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf8") : "",
		];
	}

	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}

	async writeFull(
		path: string,
		content: string,
		_mtimeMs: number,
		_title?: unknown,
		expectedSize?: number | null,
	): Promise<void> {
		if (this.failWrites > 0) {
			this.failWrites -= 1;
			this.failedWriteStarted.resolve();
			await this.releaseFailedWrite.promise;
			throw new Error("transient backend write failure");
		}
		const current = this.files.get(path) ?? null;
		const actualSize = current === null ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new Error(`backend conflict for ${path}: expected ${expectedSize}, found ${actualSize}`);
		}
		this.files.set(path, content);
	}

	async updateSessionTitle(_path: string, _title: unknown, _mtimeMs: number): Promise<void> {}

	async truncate(path: string, _mtimeMs: number): Promise<void> {
		this.files.set(path, "");
	}

	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}

	async move(src: string, dst: string, _mtimeMs: number): Promise<void> {
		const content = this.files.get(src);
		if (content === undefined) throw new Error(`ENOENT: ${src}`);
		this.files.delete(src);
		this.files.set(dst, content);
	}
}

describe("late atomic rollback preserves a newer durable write", () => {
	it("keeps the queued replacement durable when its predecessor rejects", async () => {
		const backend = new GatedBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const path = "session.jsonl";
		const base = "base-line\n";
		storage.writeTextSync(path, base);
		await storage.drain();
		const baseSize = Buffer.byteLength(base, "utf8");

		backend.failWrites = 1;
		const atomic = storage.writeTextAtomic(path, "atomic-A-body\n", { expectedSize: baseSize });
		await backend.failedWriteStarted.promise;

		const bBody = "B-replacement-with-a-different-size\n";
		storage.writeTextSync(path, bBody);
		backend.releaseFailedWrite.resolve();
		await expect(atomic).rejects.toThrow("transient backend write failure");
		await storage.confirmWrites(path);

		const bSize = Buffer.byteLength(bBody, "utf8");
		expect(backend.files.get(path)).toBe(bBody);
		expect(storage.statSync(path).size).toBe(bSize);
		storage.writeTextSync(path, "C\n", { expectedSize: bSize });
	});
});
