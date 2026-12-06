import { readFileSync, writeFileSync } from "node:fs";
import { ShellOwner } from "../../src/exec/shell-owner";
import type { ShellOwnerRecord } from "../../src/exec/shell-owner-protocol";
const [recordPath, receiptPath] = process.argv.slice(2);
if (!recordPath || !receiptPath) throw new Error("Receiver fixture needs record JSON path and receipt output path");
const record = JSON.parse(readFileSync(recordPath, "utf8")) as ShellOwnerRecord;
const owner = new ShellOwner(record.socketPath); let output = "";
try {
 const result = await owner.resume(record).run({ command: record.command }, (_error, chunk) => { output += chunk; });
 writeFileSync(receiptPath, JSON.stringify({ sessionId: record.sessionId, runId: record.runId, receiverPid: process.pid, output, result }), { mode: 0o600 });
} finally { await owner.request("close"); }
