/**
 * CLI a watcher runs after a session's process is hard-killed.
 *
 * Usage: `bun hard-kill-record-cli.ts <session.jsonl> [pid]`
 *
 * Appends one `session_exit` record with cause `sigkill` when the session's
 * owner is gone, and prints `appended` or the reason it wrote nothing. Exit 0
 * either way: a live owner is not a failure, it is a kill the watcher saw too
 * soon, and the next pass records it.
 */
import { appendHardKillExit } from "./hard-kill-record";
import { isSessionLeaseHeld } from "./session-storage";
import { readSessionTail } from "./hard-kill-record";
import * as fs from "node:fs";

const sessionFile = process.argv[2];
if (!sessionFile) {
	process.stderr.write("usage: hard-kill-record-cli.ts <session.jsonl> [pid]\n");
	process.exit(2);
}
const pidArg = process.argv[3];
const pid = pidArg === undefined ? undefined : Number.parseInt(pidArg, 10);
const tail = readSessionTail(fs.readFileSync(sessionFile, "utf8"));
const ownerAlive = tail ? isSessionLeaseHeld(tail.sessionId) : false;
const result = appendHardKillExit(sessionFile, {
	pid: Number.isSafeInteger(pid) ? pid : undefined,
	ownerAlive,
});
process.stdout.write(`${result.appended ? "appended" : result.skip}\n`);
