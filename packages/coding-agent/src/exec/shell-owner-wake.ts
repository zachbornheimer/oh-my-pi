import { constants, closeSync, existsSync, openSync, writeSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { connect } from "node:net";
import { spawnSync } from "node:child_process";
import type { ShellOwnerJob, ShellOwnerRecord } from "./shell-owner-protocol";
import { privateOwnerDirectory, writeOwnerState } from "./shell-owner-store";

/** Match the holder's existing job-path authority without launching a substitute shell. */
export function registerOwnerJob(socketPath: string, shell: string, runId: string, job: ShellOwnerJob): ShellOwnerRecord {
 if (!job.sessionId || /[\r\n\0]/.test(job.sessionId)) throw new Error("Invalid shell owner session id");
 const owner = process.env.OMP_JOBOWNER;
 const dir = join(socketPath + ".jobs", runId);
 let holderDir: string | undefined;
 if (owner && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(job.sessionId)) {
  const result = spawnSync(owner, ["path", job.sessionId, job.toolCallId], { encoding: "utf8", timeout: 5_000, env: { ...process.env, JOBS_ROOT: process.env.OMP_JOBS_ROOT ?? process.env.JOBS_ROOT } });
  if (result.error || result.status !== 0) throw new Error(result.stderr || String(result.error));
  holderDir = result.stdout.trim();
  if (!holderDir) throw new Error("Job path authority returned no directory");
 }
 privateOwnerDirectory(dir);
 const record = { ...job, socketPath, shell, runId, dir, holderDir };
 writeOwnerState(join(dir, "native-owner.json"), record);
 writeFileSync(join(dir, "identity"), job.toolCallId, { mode: 0o600 });
 writeFileSync(join(dir, "cmd"), job.command, { mode: 0o600 });
 writeFileSync(join(dir, "pid"), String(process.pid), { mode: 0o600 });
 if (holderDir) {
  privateOwnerDirectory(holderDir);
  writeFileSync(join(holderDir, "claimed"), "native-shell-owner", { mode: 0o600 });
  writeFileSync(join(holderDir, "cmd"), job.command, { mode: 0o600 });
  writeFileSync(join(holderDir, "pid"), String(process.pid), { mode: 0o600 });
  writeOwnerState(join(holderDir, "native-owner.json"), record);
 }
 if (holderDir && !existsSync(join(holderDir, "wake.fifo"))) {
  const result = spawnSync("mkfifo", ["-m", "600", join(holderDir, "wake.fifo")], { timeout: 5_000 });
  if (result.error || result.status !== 0) throw new Error("Unable to create native owner holder FIFO");
 }
 return record;
}
function notifyFifo(path: string, text: string): boolean {
 let fd: number;
 try { fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK); }
 catch (error) { if (["ENOENT", "ENXIO"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
 try { writeSync(fd, text); return true; } finally { closeSync(fd); }
}
/** One wake channel wins: the existing terminal holder, otherwise the broker's marked event. */
export async function wakeShellOwnerHost(record: ShellOwnerRecord, reason: string): Promise<void> {
 const root = process.env.OMP_JOBS_ROOT ?? process.env.JOBS_ROOT ?? join(homedir(), ".local/state/omp-broker/jobs");
 const event = JSON.stringify({ op: "wake", kind: "event", text: reason }) + "\n";
 if (notifyFifo(join(root, record.sessionId, "viewer.fifo"), event)) return;
 // Holder opens/checks done.json after the park ack, so no reader is safe at completion.
 const socketPath = process.env.OMP_BROKER_SOCK ?? process.env.BROKER_SOCK ?? join(homedir(), ".local/state/omp-broker/broker.sock");
 const waiting = Promise.withResolvers<void>();
 const socket = connect(socketPath); let response = "";
 socket.setTimeout(5_000, () => socket.destroy(new Error("Shell owner broker wake deadline exceeded")));
 socket.once("connect", () => socket.write(`EVENT ${record.sessionId} ${reason.replace(/[\r\n]/g, " ")}\n`));
 socket.on("data", chunk => { response += chunk; if (response.includes("\n")) { socket.end(); response.startsWith("OK ") ? waiting.resolve() : waiting.reject(new Error(response.trim())); } });
 socket.once("error", waiting.reject);
 socket.once("end", () => { if (!response.includes("\n")) waiting.reject(new Error("Shell owner broker closed without acknowledgement")); });
 await waiting.promise;
}
export function wakeOwnerToolFifo(record: ShellOwnerRecord): void {
 if (!record.holderDir) return;
 const done = readFileSync(join(record.dir, "done.json"));
 writeFileSync(join(record.holderDir, "done.json"), done, { mode: 0o600 });
 notifyFifo(join(record.holderDir, "wake.fifo"), "1");
}
