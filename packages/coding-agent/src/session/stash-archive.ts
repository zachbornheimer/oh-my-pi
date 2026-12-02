/** Append-only draft stash events, stored beside the session's artifacts. */
export const STASH_ARCHIVE_FILE = "stash-archive.jsonl";
export enum StashEvent {
	Stashed = "stashed",
	Restored = "restored",
}
export interface StashArchiveRecord {
	readonly event: StashEvent;
	readonly id: string;
	readonly at: string;
	readonly text?: string;
	readonly attachments?: { readonly images: number; readonly texts: number };
}
export interface LeftoverDraft {
	readonly id: string;
	readonly at: string;
	readonly text: string;
}
export function encodeRecord(record: StashArchiveRecord): string {
	return `${JSON.stringify(record)}\n`;
}
/** Recover un-restored drafts in stash order; tolerate incomplete/corrupt lines. */
export function leftoverDrafts(content: string): LeftoverDraft[] {
	const open = new Map<string, LeftoverDraft>();
	for (const line of content.split("\n")) {
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof record !== "object" || record === null) continue;
		const { event, id, at, text } = record as Record<string, unknown>;
		if (typeof id !== "string" || typeof at !== "string") continue;
		if (event === StashEvent.Restored) open.delete(id);
		else if (event === StashEvent.Stashed && typeof text === "string") open.set(id, { id, at, text });
	}
	return [...open.values()];
}
