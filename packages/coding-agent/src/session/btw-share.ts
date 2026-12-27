import { prompt } from "@oh-my-pi/pi-utils";
import { type BtwHistoryRecord, getBtwTurns } from "./btw-history-model";
import btwShareTemplate from "../prompts/steering/btw-share.md" with { type: "text" };
import { escapeHarnessTags } from "./harness-tags";

/** `customType` of the row a shared `/btw` thread becomes in the main session. */
export const BTW_SHARE_MESSAGE_TYPE = "btw-share";

/** Which topics `/btw-share` picks, newest first: one index per topic, or all of them. */
export type BtwShareSelection = { kind: "all" } | { kind: "recent"; indices: readonly number[] };

export interface BtwShareDetails {
	topicIds: readonly string[];
	turns: number;
}

/** `/btw-share` arguments: none is the newest thread, `all` every thread, numbers pick threads (1 = newest). */
export function parseBtwShareSelection(args: string): BtwShareSelection | undefined {
	const words = args.split(/[\s,]+/).filter(Boolean);
	if (words.length === 0) return { kind: "recent", indices: [1] };
	if (words.length === 1 && words[0]!.toLowerCase() === "all") return { kind: "all" };
	const indices = words.map(word => (/^\d+$/.test(word) ? Number(word) : 0));
	return indices.every(index => Number.isSafeInteger(index) && index >= 1) ? { kind: "recent", indices } : undefined;
}

/** Resolves a selection against the history, returned oldest first; unknown indices are dropped. */
export function selectBtwShareRecords(
	records: readonly BtwHistoryRecord[],
	selection: BtwShareSelection,
): BtwHistoryRecord[] {
	const oldestFirst = [...records].sort((a, b) => a.createdAt - b.createdAt);
	if (selection.kind === "all") return oldestFirst;
	const picked = new Set<BtwHistoryRecord>();
	for (const index of selection.indices) {
		const record = oldestFirst.at(-index);
		if (index >= 1 && record) picked.add(record);
	}
	return oldestFirst.filter(record => picked.has(record));
}

/** Side-channel text must neither close the share block nor forge a harness tag. */
function safe(text: string): string {
	return escapeHarnessTags(text).replace(/<(?=\/?(?:btw-answer|btw-thread|user)\b)/gi, "&lt;");
}

function attribute(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll('"', "&quot;")
		.replaceAll(/\s+/g, " ")
		.trim();
}

/**
 * The prompt that hands the model whole `/btw` threads, follow-ups included, framed as a side
 * channel the user chose to share. Returns undefined when `records` is empty.
 */
export function renderBtwSharePrompt(records: readonly BtwHistoryRecord[]): string | undefined {
	if (records.length === 0) return undefined;
	return prompt.render(btwShareTemplate, {
		plural: records.length > 1,
		count: records.length,
		topics: records.map((record, position) => ({
			index: position + 1,
			topic: attribute(record.title ?? record.question),
			turns: getBtwTurns(record).map(turn => ({
				question:
					safe(turn.question) +
					(turn.images?.length ? `\n[${turn.images.length} image(s) attached in transcript order]` : ""),
				status: turn.status,
				answer: safe(turn.error && !turn.answer ? `[${turn.error}]` : turn.answer),
			})),
		})),
	});
}
