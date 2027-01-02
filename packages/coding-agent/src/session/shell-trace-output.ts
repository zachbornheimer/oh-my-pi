/**
 * A bash result's `details.trace.history` replays the output its `content` already holds. The session file stores
 * that text once: a replay record whose text is a slice of the result text persists as `textAt: [offset, length]`,
 * and loading puts the text back. Text the result no longer shows stays in the history, its only copy.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry } from "./session-entries";

/** The bash result's history and the text block it replays, when `entry` carries both. */
function replayOf(entry: FileEntry) {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
	const details = entry.message.details;
	if (!isRecord(details) || !isRecord(details.trace) || !Array.isArray(details.trace.history)) return undefined;
	const block = entry.message.content.find(part => part.type === "text");
	if (!block) return undefined;
	const history: unknown[] = details.trace.history;
	return { message: entry.message, details, trace: details.trace, history, text: block.text };
}

/**
 * The entry to serialize; the live one is not changed. `persistedLength` bounds the references to the part of the
 * result text that persistence keeps.
 */
export function referenceShellOutput(entry: FileEntry, persistedLength: (text: string) => number): FileEntry {
	const replay = replayOf(entry);
	if (!replay) return entry;
	const text = replay.text.slice(0, persistedLength(replay.text));
	let history: unknown[] | undefined;
	// Records follow the output's order, so the search resumes where the last one matched.
	let from = 0;
	for (let i = 0; i < replay.history.length; i++) {
		const event = replay.history[i];
		if (!isRecord(event) || event.kind !== "Output" || typeof event.text !== "string" || !event.text) continue;
		let at = text.indexOf(event.text, from);
		if (at < 0) at = text.indexOf(event.text);
		if (at < 0) continue;
		from = at + event.text.length;
		const { text: output, ...rest } = event;
		history ??= replay.history.slice();
		history[i] = { ...rest, textAt: [at, (output as string).length] };
	}
	if (!history) return entry;
	const details = { ...replay.details, trace: { ...replay.trace, history } };
	return { ...entry, message: { ...replay.message, details } } as FileEntry;
}

/** Put referenced output back into freshly loaded entries, in place. */
export function restoreShellOutput(entries: FileEntry[]): void {
	for (const entry of entries) {
		const replay = replayOf(entry);
		if (!replay) continue;
		for (const event of replay.history) {
			if (!isRecord(event) || !Array.isArray(event.textAt)) continue;
			const [at, length] = event.textAt as [number, number];
			event.text = replay.text.slice(at, at + length);
			delete event.textAt;
		}
	}
}
