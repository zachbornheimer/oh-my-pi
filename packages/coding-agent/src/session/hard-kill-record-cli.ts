/**
 * CLI a watcher runs after a session's process is hard-killed.
 *
 * Usage: `bun hard-kill-record-cli.ts <session.jsonl> [pid] [wait-status]`
 *
 * Appends one `session_exit` record with cause `sigkill` when the session's
 * owner is gone, and prints `appended` or the reason it wrote nothing. A
 * wait-status (the raw `waitpid` status) overrides that cause when the parent
 * reaped the child; omitted, the record is still sigkill. Exit 0 either way:
 * a live owner, a missing file, or a failed probe is not a failure the
 * watcher retries against, and a stack trace would hide the reason.
 */
import * as fs from "node:fs";
import { appendHardKillExit, causeFromWaitStatus, readSessionTail, type SessionTail } from "./hard-kill-record";
import { isSessionLeaseHeld } from "./session-storage";

const sessionFile = process.argv[2];
if (!sessionFile) {
	process.stderr.write("usage: hard-kill-record-cli.ts <session.jsonl> [pid] [wait-status]\n");
	process.exit(2);
}

function report(line: string): void {
	process.stdout.write(`${line}\n`);
}

const pidArg = process.argv[3];
const pid = pidArg === undefined ? undefined : Number.parseInt(pidArg, 10);
const statusArg = process.argv[4];
const status = statusArg === undefined ? undefined : Number.parseInt(statusArg, 10);

let tail: SessionTail | undefined;
try {
	const content = fs.readFileSync(sessionFile, "utf8");
	tail = readSessionTail(content);
} catch {
	report("read-failed");
	process.exit(0);
}

if (!tail) {
	report("no-session");
} else {
	const ownerAlive = isSessionLeaseHeld(tail.sessionId);
	try {
		const result = appendHardKillExit(sessionFile, {
			pid: Number.isSafeInteger(pid) ? pid : undefined,
			cause: Number.isSafeInteger(status) ? causeFromWaitStatus(status) : { kind: "unknown" },
			ownerAlive,
		});
		report(result.appended ? "appended" : (result.skip ?? "lease-unknown"));
	} catch {
		report("append-failed");
	}
}
