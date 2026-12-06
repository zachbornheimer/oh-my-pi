import { transcriptMessages, type TranscriptRecord } from "@oh-my-pi/pi-natives";
import { readSessionInfo, type SessionInfo } from "../session/session-listing";
import type { TimeWindow } from "../session/time-window";
import type { ArchiveDatabase } from "./archive-database";
import { NeonArchiveQueries, type StoredSession } from "./neon-archive-queries";
import { withTranscriptFile } from "./transcript-file-adapter";

const ALL_RECORDS = 0xffff_ffff;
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

/** Coordinates durable archive lines with the existing native transcript readers. */
export class NeonTranscriptSource {
	readonly #queries: NeonArchiveQueries;
	constructor(database: ArchiveDatabase) { this.#queries = new NeonArchiveQueries(database); }

	async readSession(file: StoredSession, signal?: AbortSignal): Promise<StoredTranscript | undefined> {
		const lines = await this.#queries.listTranscriptLines(file.path);
		return withTranscriptFile(lines, file.content, file.mtime_ms, async (local, messages) => {
			const info = await readSessionInfo(local);
			if (!info) return undefined;
			return { info, messages, records: await transcriptMessages({ path: local, limit: ALL_RECORDS, signal }) };
		});
	}

	async readMessages(file: StoredSession, options: MessageOptions): Promise<TranscriptRecord[]> {
		const lines = await this.#queries.listTranscriptLines(file.path);
		return withTranscriptFile(lines, file.content, file.mtime_ms, local => transcriptMessages({
			path: local, kinds: options.kinds as string[] | undefined, ...options.window,
			limit: options.limit, signal: options.signal,
		}));
	}
}
