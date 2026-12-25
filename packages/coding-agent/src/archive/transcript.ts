/** The `archive.transcript` view: one session file rendered within a character budget by the shared transcript view. */
import { parseSessionFileName } from "../session/session-listing";
import type { TimeWindow } from "../session/time-window";
import { renderTranscriptRecords, type TranscriptDetailRequest, type TranscriptView } from "../session/transcript-view";
import { readTranscript, type TranscriptReadOptions } from "./activity";
import type { ArchiveView } from "./archive";

/** One rendered transcript and the file it came from. */
export interface ArchiveTranscript extends TranscriptView {
	file: string;
	/** The id prefix the caller named when it was not the full session id; `null` for an exact id or file. */
	resolvedFromPrefix: string | null;
}

/** The scanner's `limit` is a u32; this reads every record. */
const ALL_RECORDS = 0xffff_ffff;

/**
 * One transcript, a session by id prefix or any transcript file, rendered within `options.budget` characters.
 * `turns` is one turn or an inclusive range, negative counting back from the last; every turn when omitted.
 *
 * @throws {ToolError} when no session or several match, or the file is not readable.
 */
export async function archiveTranscript(
	idOrFile: string,
	options: {
		budget: number;
		detail: TranscriptDetailRequest;
		kinds?: TranscriptReadOptions["kinds"];
		turns: number | readonly [number, number] | undefined;
		window: TimeWindow | undefined;
		signal?: AbortSignal;
	},
): Promise<ArchiveView<ArchiveTranscript>> {
	const { file, records, resolvedFromPrefix } = await readTranscript(idOrFile, {
		limit: ALL_RECORDS,
		kinds: options.kinds,
		signal: options.signal,
	});
	const title = resolvedFromPrefix
		? `Transcript (id prefix "${resolvedFromPrefix}" matched ${parseSessionFileName(file)?.id ?? file})`
		: "Transcript";
	const view = renderTranscriptRecords(records, { ...options, title });
	return { text: view.text, records: { file, ...view, resolvedFromPrefix } };
}
