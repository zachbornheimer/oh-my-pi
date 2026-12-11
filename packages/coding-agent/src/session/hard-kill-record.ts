/**
 * Exit record for a session whose process was hard-killed.
 *
 * SIGKILL cannot be caught, so the dying process never writes its own
 * `session_exit` (see `#recordSessionExit`, which covers SIGTERM, SIGHUP,
 * SIGINT and fatal errors). A process that outlives the victim — the launcher
 * that spawned it, the reaper that notices the lease is gone — appends the
 * same record afterwards, once the session's ownership lease is free. The
 * lease is an OS lock the kernel drops when the owner exits, so a free lease
 * means the owner is gone and no live writer races this append.
 *
 * The record is one JSONL line of the same shape `#recordSessionExit` writes,
 * so a reader that already understands `session_exit` sees the cause without a
 * second format. The line goes to the session file the caller names; that file
 * is the transcript the store holds, local or SQL.
 */
import * as fs from "node:fs";

export const HARD_KILL_EXIT_REASON = "sigkill";
export const HARD_KILL_EXIT_KIND = "signal";
export const HARD_KILL_EXIT_CUSTOM_TYPE = "session_exit";

/** One line of a session JSONL file, parsed only far enough to chain an exit record. */
interface SessionLine {
	type?: string;
	id?: string;
}

export interface HardKillExitRecord {
	type: "custom";
	customType: typeof HARD_KILL_EXIT_CUSTOM_TYPE;
	id: string;
	parentId: string | null;
	timestamp: string;
	data: {
		reason: typeof HARD_KILL_EXIT_REASON;
		kind: typeof HARD_KILL_EXIT_KIND;
		recordedAt: string;
		/** The pid the watcher saw die, when the caller knows it. */
		pid?: number;
	};
}

/** A fresh 8-hex entry id, retried until it is not already in `taken`. */
function freshId(taken: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 100; attempt++) {
		const id = crypto.randomUUID().slice(-8);
		if (!taken.has(id)) return id;
	}
	return crypto.randomUUID().replace(/-/g, "");
}

/** The session id and the leaf entry id of a JSONL transcript, or undefined when it holds no session. */
export function readSessionTail(content: string): { sessionId: string; leafId: string | null; taken: Set<string> } | undefined {
	let sessionId: string | undefined;
	let leafId: string | null = null;
	const taken = new Set<string>();
	for (const raw of content.split("\n")) {
		if (raw.length === 0) continue;
		let parsed: SessionLine;
		try {
			parsed = JSON.parse(raw) as SessionLine;
		} catch {
			continue;
		}
		if (typeof parsed.id === "string") {
			taken.add(parsed.id);
			leafId = parsed.id;
		}
		if (parsed.type === "session" && typeof parsed.id === "string") sessionId = parsed.id;
	}
	if (!sessionId) return undefined;
	return { sessionId, leafId, taken };
}

/** Whether the transcript already ends in an exit record, so a second watcher does not write another. */
export function transcriptEndsWithExit(content: string): boolean {
	const lines = content.split("\n").filter(line => line.length > 0);
	const last = lines[lines.length - 1];
	if (!last) return false;
	try {
		const parsed = JSON.parse(last) as { type?: string; customType?: string };
		return parsed.type === "custom" && parsed.customType === HARD_KILL_EXIT_CUSTOM_TYPE;
	} catch {
		return false;
	}
}

/**
 * The exit record a hard kill leaves, chained onto `tail`. `now` is injectable
 * so a test asserts the exact line.
 */
export function hardKillExitRecord(
	tail: { leafId: string | null; taken: ReadonlySet<string> },
	options?: { now?: Date; pid?: number },
): HardKillExitRecord {
	const recordedAt = (options?.now ?? new Date()).toISOString();
	const record: HardKillExitRecord = {
		type: "custom",
		customType: HARD_KILL_EXIT_CUSTOM_TYPE,
		id: freshId(tail.taken),
		parentId: tail.leafId,
		timestamp: recordedAt,
		data: { reason: HARD_KILL_EXIT_REASON, kind: HARD_KILL_EXIT_KIND, recordedAt },
	};
	if (options?.pid !== undefined) record.data.pid = options.pid;
	return record;
}

/** Why {@link appendHardKillExit} wrote nothing. */
export type HardKillSkip = "no-session" | "already-recorded" | "owner-alive" | "lease-unknown";

export interface HardKillAppendResult {
	appended: boolean;
	skip?: HardKillSkip;
	record?: HardKillExitRecord;
}

/**
 * Append a `session_exit` record with cause `sigkill` to `sessionFile`, once
 * its owner is gone.
 *
 * Refuses while the ownership lease is held or cannot be probed: a live owner
 * is still writing, and a record appended under it would race that writer's
 * full rewrite. A transcript that already ends in an exit record is left
 * alone, so two watchers of one death write one record.
 */
export function appendHardKillExit(
	sessionFile: string,
	options?: {
		now?: Date;
		pid?: number;
		/**
		 * Whether the session's owner is still alive. A launcher passes the
		 * answer of its own wait; a reaper passes the ownership-lease probe.
		 * `null` means the probe failed, and nothing is written: a record must
		 * never land while a live owner may still be rewriting the transcript.
		 */
		ownerAlive?: boolean | null;
	},
): HardKillAppendResult {
	const content = fs.readFileSync(sessionFile, "utf8");
	const tail = readSessionTail(content);
	if (!tail) return { appended: false, skip: "no-session" };
	if (transcriptEndsWithExit(content)) return { appended: false, skip: "already-recorded" };
	if (options?.ownerAlive === null) return { appended: false, skip: "lease-unknown" };
	if (options?.ownerAlive) return { appended: false, skip: "owner-alive" };
	const record = hardKillExitRecord(tail, options);
	fs.appendFileSync(sessionFile, `${JSON.stringify(record)}\n`);
	return { appended: true, record };
}
