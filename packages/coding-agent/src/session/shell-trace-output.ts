/**
 * A bash result's `details.trace` replays text the entry already holds: `history` records repeat the result
 * `content`, and a nested unit's `source` repeats part of `script`. The session file stores that text once, as
 * `[offset, length]` into the holder (`textAt`, `sourceAt`), and loading puts it back. Text the holder no longer
 * shows stays where it was, as its only copy.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { FileEntry } from "./session-entries";

/** The bash result's trace and the texts it replays, when `entry` carries one. */
function tracedResult(entry: FileEntry) {
	// Loaders hand over whatever a line parsed to, so the shape is checked before it is read.
	if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "toolResult")
		return undefined;
	const message = entry.message;
	const details = message.details;
	if (!isRecord(details) || !isRecord(details.trace) || typeof details.trace.script !== "string") return undefined;
	const block = Array.isArray(message.content) ? message.content.find(part => part.type === "text") : undefined;
	return { message, details, trace: details.trace, script: details.trace.script, output: block?.text ?? "" };
}

/** `records` with each `key` string that `holder` contains replaced by its place in it; undefined when none is. */
function referenced(records: unknown, key: "text" | "source", holder: string): unknown[] | undefined {
	if (!Array.isArray(records) || !holder) return undefined;
	let changed: unknown[] | undefined;
	// Records follow the holder's order, so the search resumes where the last one matched.
	let from = 0;
	for (let i = 0; i < records.length; i++) {
		const record: unknown = records[i];
		if (!isRecord(record)) continue;
		const text = record[key];
		if (typeof text !== "string" || !text) continue;
		let at = holder.indexOf(text, from);
		if (at < 0) at = holder.indexOf(text);
		if (at < 0) continue;
		from = at + text.length;
		const rest: Record<string, unknown> = { ...record, [`${key}At`]: [at, text.length] };
		delete rest[key];
		changed ??= records.slice();
		changed[i] = rest;
	}
	return changed;
}

function resolve(records: unknown, key: "text" | "source", holder: string): void {
	if (!Array.isArray(records)) return;
	for (const record of records) {
		if (!isRecord(record)) continue;
		const place = record[`${key}At`];
		if (!Array.isArray(place)) continue;
		const [at, length] = place;
		if (typeof at !== "number" || typeof length !== "number") continue;
		record[key] = holder.slice(at, at + length);
		delete record[`${key}At`];
	}
}

/**
 * The entry to serialize; the live one is not changed. `persistedLength` bounds the references to the part of a
 * holder that persistence keeps.
 */
export function referenceShellOutput(entry: FileEntry, persistedLength: (text: string) => number): FileEntry {
	const traced = tracedResult(entry);
	if (!traced) return entry;
	const history = referenced(traced.trace.history, "text", traced.output.slice(0, persistedLength(traced.output)));
	const units = referenced(traced.trace.units, "source", traced.script.slice(0, persistedLength(traced.script)));
	if (!history && !units) return entry;
	const trace = { ...traced.trace, ...(history ? { history } : {}), ...(units ? { units } : {}) };
	return { ...entry, message: { ...traced.message, details: { ...traced.details, trace } } } as FileEntry;
}

/** Put referenced text back into a freshly loaded entry, in place. */
export function restoreShellOutput(entry: FileEntry): void {
	const traced = tracedResult(entry);
	if (!traced) return;
	resolve(traced.trace.history, "text", traced.output);
	resolve(traced.trace.units, "source", traced.script);
}
