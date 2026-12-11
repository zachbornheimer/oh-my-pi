/**
 * Exit record for a session whose process was hard-killed.
 *
 * SIGKILL cannot be caught, so the dying process never writes its own
 * `session_exit` (see `#recordSessionExit`, which covers SIGTERM, SIGHUP,
 * SIGINT and fatal errors). A process that outlives the victim — the launcher
 * that spawned it, the reaper that notices the lease is gone — appends the
 * same record afterwards, once it knows the owner is gone. The ownership lease
 * is an OS lock the kernel drops when the owner exits, so a free lease means
 * the owner is gone and no live writer races this append.
 *
 * The record is one JSONL line of the same shape `#recordSessionExit` writes,
 * so a reader that already understands `session_exit` sees the cause without a
 * second format. The line goes to the session file the caller names; that file
 * is the transcript the store holds, local or SQL.
 */
import * as fs from "node:fs";
import { type SessionEntry, resolveSessionLeafId } from "./session-entries";

export const HARD_KILL_EXIT_REASON = "sigkill";
export const HARD_KILL_EXIT_KIND = "signal";
export const HARD_KILL_EXIT_CUSTOM_TYPE = "session_exit";

/** Kinds `readSessionExit` accepts. `exit` and `unknown` are still exits. */
export type ExitKind = "normal" | "signal" | "fatal" | "process_exit";

/** What a parent observed, not what the dead process claimed. */
export type ReapedCause =
	| { kind: "signal"; signal: number }
	| { kind: "exit"; code: number }
	| { kind: "unknown" };

/**
 * The cause a parent can assert from `waitpid`. `WIFSIGNALED` is the low 7 bits
 * nonzero and not 0x7f; the signal number is those bits. A normal exit is the
 * high byte. Anything else is "unknown, process gone, no reaper".
 */
export function causeFromWaitStatus(status: number): ReapedCause {
	const stopped = (status & 0xff) === 0x7f;
	const signal = status & 0x7f;
	if (!stopped && signal !== 0) return { kind: "signal", signal };
	if ((status & 0xff) === 0) return { kind: "exit", code: (status >> 8) & 0xff };
	return { kind: "unknown" };
}

export function reasonForCause(cause: ReapedCause): string {
	if (cause.kind === "signal") return cause.signal === 9 ? "sigkill" : `signal:${cause.signal}`;
	if (cause.kind === "exit") return `exit:${cause.code}`;
	return "unknown, process gone, no reaper";
}

/** A kind the session_exit reader accepts. An unreaped death is still an exit. */
export function kindForCause(cause: ReapedCause): ExitKind {
	return cause.kind === "signal" ? "signal" : "process_exit";
}

/** One parsed transcript line, kept only when it is a session entry. */
interface ParsedLine {
	raw: string;
	entry: SessionEntry | undefined;
}

export interface HardKillExitRecord {
	type: "custom";
	customType: typeof HARD_KILL_EXIT_CUSTOM_TYPE;
	id: string;
	parentId: string | null;
	timestamp: string;
	data: {
		reason: string;
		kind: ExitKind;
		recordedAt: string;
		/** The signal number from waitpid, when the parent reaped a signal death. */
		signal?: number;
		/** The exit code from waitpid, when the parent reaped a normal exit. */
		code?: number;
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
function parseLine(raw: string): ParsedLine {
	try {
		const parsed = JSON.parse(raw) as { type?: unknown; id?: unknown };
		if (parsed.type === "session" || typeof parsed.id !== "string") return { raw, entry: undefined };
		return { raw, entry: parsed as SessionEntry };
	} catch {
		return { raw, entry: undefined };
	}
}

/** The session id, the active leaf, and every entry id of a JSONL transcript. */
export function readSessionTail(content: string): { sessionId: string; leafId: string | null; taken: Set<string> } | undefined {
	let sessionId: string | undefined;
	const entries: SessionEntry[] = [];
	const taken = new Set<string>();
	for (const raw of content.split("\n")) {
		if (raw.length === 0) continue;
		const parsed = parseLine(raw);
		if (!parsed.entry) {
			try {
				const header = JSON.parse(raw) as { type?: string; id?: string };
				if (header.type === "session" && typeof header.id === "string") sessionId = header.id;
			} catch {
				// A partial last line is not a session.
			}
			continue;
		}
		entries.push(parsed.entry);
		taken.add(parsed.entry.id);
	}
	if (!sessionId) return undefined;
	return { sessionId, leafId: resolveSessionLeafId(entries), taken };
}

/** Whether the transcript's last complete line is already an exit record. */
export function transcriptEndsWithExit(content: string): boolean {
	const lines = content.split("\n").filter(line => line.length > 0);
	for (let index = lines.length - 1; index >= 0; index--) {
		const parsed = parseLine(lines[index]);
		if (!parsed.entry) continue;
		return parsed.entry.type === "custom" && parsed.entry.customType === HARD_KILL_EXIT_CUSTOM_TYPE;
	}
	return false;
}

/**
 * The exit record a hard kill leaves, chained onto `tail`. `now` is injectable
 * so a test asserts the exact line.
 */
export function hardKillExitRecord(
	tail: { leafId: string | null; taken: ReadonlySet<string> },
	options?: { now?: Date; pid?: number; cause?: ReapedCause },
): HardKillExitRecord {
	const recordedAt = (options?.now ?? new Date()).toISOString();
	const cause = options?.cause ?? { kind: "unknown" as const };
	const record: HardKillExitRecord = {
		type: "custom",
		customType: HARD_KILL_EXIT_CUSTOM_TYPE,
		id: freshId(tail.taken),
		parentId: tail.leafId,
		timestamp: recordedAt,
		data: { reason: reasonForCause(cause), kind: kindForCause(cause), recordedAt },
	};
	if (cause.kind === "signal") record.data.signal = cause.signal;
	if (cause.kind === "exit") record.data.code = cause.code;
	if (options?.pid !== undefined) record.data.pid = options.pid;
	return record;
}

/** Why {@link appendHardKillExit} wrote nothing. */
export type HardKillSkip = "no-session" | "already-recorded" | "owner-alive" | "lease-unknown" | "changed";

export interface HardKillAppendResult {
	appended: boolean;
	skip?: HardKillSkip;
	record?: HardKillExitRecord;
}

/**
 * Append a `session_exit` record with cause `sigkill` to `sessionFile`, once
 * its owner is gone.
 *
 * `ownerAlive` must be `false`. An omitted answer, `true`, or `null` (a probe
 * that failed) writes nothing: a record must never land while a live owner may
 * still be rewriting the transcript.
 *
 * The append runs under the session file's publish lock and only lands when
 * the file is still what was read, so two watchers of one death write one
 * record and a kill that left a partial last line still gets a record on its
 * own line.
 */
export function appendHardKillExit(
	sessionFile: string,
	options?: {
		now?: Date;
		pid?: number;
		/** What the parent observed. Omitted means nobody reaped the child. */
		cause?: ReapedCause;
		/**
		 * Whether the session's owner is still alive. A launcher passes the
		 * answer of its own wait; a reaper passes the ownership-lease probe.
		 * Anything but `false` writes nothing.
		 */
		ownerAlive?: boolean | null;
	},
): HardKillAppendResult {
	if (options?.ownerAlive !== false) {
		return { appended: false, skip: options?.ownerAlive ? "owner-alive" : "lease-unknown" };
	}
	const content = fs.readFileSync(sessionFile, "utf8");
	const tail = readSessionTail(content);
	if (!tail) return { appended: false, skip: "no-session" };
	if (transcriptEndsWithExit(content)) return { appended: false, skip: "already-recorded" };
	const record = hardKillExitRecord(tail, options);
	const separator = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
	const line = `${separator}${JSON.stringify(record)}\n`;
	const current = fs.readFileSync(sessionFile, "utf8");
	if (current !== content) return { appended: false, skip: "changed" };
	fs.appendFileSync(sessionFile, line);
	return { appended: true, record };
}

