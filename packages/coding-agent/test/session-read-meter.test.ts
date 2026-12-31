import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { logger } from "@oh-my-pi/pi-utils";

const rows = ["x".repeat(1000), "é\n".repeat(200)];

async function storageOver(bodies: string[]) {
	const paths = bodies.map((_, i) => `/private/session-${i}.jsonl`);
	const backend = {
		init: async () => {},
		loadIndex: async () => bodies.map((body, i) => ({ path: paths[i]!, size: Buffer.byteLength(body), mtimeMs: 1 })),
		readFull: async (path: string) => bodies[paths.indexOf(path)] ?? null,
		readSlices: async () => ["ab", "c"] as [string, string],
	} as unknown as SessionStorageBackend;
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { storage, paths };
}

describe("session storage read meter", () => {
	const info = spyOn(logger, "info").mockImplementation(() => {});
	afterEach(() => info.mockClear());

	it("counts decoded bytes and repeat reads of an unchanged body without naming it", async () => {
		const { storage, paths } = await storageOver(rows);
		// The first read reports at once; the rest wait for the next flush.
		await storage.readText(paths[0]!);
		info.mockClear();
		await storage.readText(paths[0]!);
		await storage.readText(paths[1]!);
		await storage.readTextSlices(paths[0]!, 2, 1);
		expect(info).not.toHaveBeenCalled();
		await storage.drain();

		expect(info.mock.calls.map(call => call[1])).toEqual([
			{ operation: "full", reads: 2, bytes: 1600, unchanged: 1, unchangedBytes: 1000 },
			{ operation: "slices", reads: 1, bytes: 3, unchanged: 0, unchangedBytes: 0 },
		]);
		expect(JSON.stringify(info.mock.calls)).not.toContain("private");
	});
});
