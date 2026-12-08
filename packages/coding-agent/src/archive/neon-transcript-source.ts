import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { transcriptMessages, type TranscriptRecord } from "@oh-my-pi/pi-natives";
import { readSessionInfo, type SessionInfo } from "../session/session-listing";
import type { TimeWindow } from "../session/time-window";
import type { ArchiveDatabase } from "./archive-database";
import type { StoredSession } from "./neon-archive-queries";

const ALL_RECORDS = 0xffff_ffff;
const WRITE_BATCH = 64;
const ENTRY_SQL = `SELECT line FROM public.omp_session_files_entries WHERE path = $1 ORDER BY seq`;

export interface StoredTranscript {
	info: SessionInfo;
	messages: number;
	records: TranscriptRecord[];
}
export interface MessageOptions {
	kinds?: readonly string[];
	window?: TimeWindow;
	limit: number;
	signal?: AbortSignal;
}

function storedLine(value: unknown): string {
	if (!value || typeof value !== "object" || !("line" in value) || typeof value.line !== "string")
		throw new Error("Archive entries returned an invalid transcript row");
	return value.line;
}

function countMessages(content: string): number {
	let count = 0;
	let start = 0;
	while (start < content.length) {
		const newline = content.indexOf("\n", start);
		const end = newline === -1 ? content.length : newline;
		let record: unknown;
		try { record = JSON.parse(content.slice(start, end)); } catch { record = undefined; }
		if (record && typeof record === "object" && "type" in record && record.type === "message") count++;
		start = end + 1;
	}
	return count;
}
/** Owns temporary JSONL compatibility with the existing native transcript readers. */
export class NeonTranscriptSource {
	constructor(private readonly database: ArchiveDatabase) {}

	async readSession(file: StoredSession, signal?: AbortSignal): Promise<StoredTranscript | undefined> {
		return this.withTranscript(file, async (local, messages) => {
			const info = await readSessionInfo(local);
			if (!info) return undefined;
			return { info, messages, records: await transcriptMessages({ path: local, limit: ALL_RECORDS, signal }) };
		});
	}

	async readMessages(file: StoredSession, options: MessageOptions): Promise<TranscriptRecord[]> {
		return this.withTranscript(file, local => transcriptMessages({
			path: local, kinds: options.kinds as string[] | undefined, ...options.window,
			limit: options.limit, signal: options.signal,
		}));
	}

	private async withTranscript<T>(file: StoredSession, work: (local: string, messages: number) => Promise<T>): Promise<T> {
		const lines = (await this.database.unsafe(ENTRY_SQL, [file.path])).map(storedLine);
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-read-"));
		try {
			const local = path.join(dir, "session.jsonl");
			const handle = await fs.open(local, "w", 0o600);
			let messages = countMessages(file.content);
			try {
				for (let offset = 0; offset < lines.length; offset += WRITE_BATCH) {
					const batch = lines.slice(offset, offset + WRITE_BATCH);
					await handle.writev(batch.map(line => Buffer.from(line)));
					for (const line of batch) messages += countMessages(line);
				}
				// The canonical writer appends the catalog's legacy/trailing fragment after append rows.
				await handle.write(file.content);
			} finally { await handle.close(); }
			await fs.utimes(local, file.mtime_ms / 1000, file.mtime_ms / 1000);
			return await work(local, messages);
		} finally { await fs.rm(dir, { recursive: true, force: true }); }
	}
}
