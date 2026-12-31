import { logger } from "@oh-my-pi/pi-utils";

/** Which storage surface returned a session body. */
export type SessionReadOperation = "full" | "slices";

interface Totals {
	reads: number;
	/** Decoded UTF-8 bytes returned by the backend; excludes protocol and TLS overhead. */
	bytes: number;
	/** Reads that returned as many bytes as the last one, at the same indexed size and mtime. */
	unchanged: number;
	unchangedBytes: number;
}

const EMIT_INTERVAL_MS = 60_000;
/** Bound on remembered revisions; the oldest is forgotten first. */
const REVISION_LIMIT = 1024;

/**
 * Aggregated count of the session bytes one storage pulled from its backend, so a database bill can be traced to
 * the process and surface that read it. Paths are held in memory to spot repeat reads and are never logged.
 */
export class SessionReadMeter {
	#totals = new Map<SessionReadOperation, Totals>();
	#revisions = new Map<string, string>();
	#emittedAt = 0;

	record(operation: SessionReadOperation, path: string, size: number, mtimeMs: number, bytes: number): void {
		let totals = this.#totals.get(operation);
		if (!totals) {
			totals = { reads: 0, bytes: 0, unchanged: 0, unchangedBytes: 0 };
			this.#totals.set(operation, totals);
		}
		totals.reads++;
		totals.bytes += bytes;
		const key = `${operation}\0${path}`;
		// The index can lag another writer; the returned length catches an append it has not seen.
		const revision = `${size}:${mtimeMs}:${bytes}`;
		if (this.#revisions.get(key) === revision) {
			totals.unchanged++;
			totals.unchangedBytes += bytes;
		} else {
			this.#revisions.delete(key);
			this.#revisions.set(key, revision);
			if (this.#revisions.size > REVISION_LIMIT) this.#revisions.delete(this.#revisions.keys().next().value!);
		}
		if (Date.now() - this.#emittedAt >= EMIT_INTERVAL_MS) this.flush();
	}

	/** Log what accumulated since the last flush, one line per operation. */
	flush(): void {
		if (this.#totals.size === 0) return;
		this.#emittedAt = Date.now();
		for (const [operation, totals] of this.#totals) logger.info("session storage reads", { operation, ...totals });
		this.#totals.clear();
	}
}
