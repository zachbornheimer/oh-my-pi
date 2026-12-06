import { chmodSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { Shell, type ShellOptions, type ShellFsRequest, type ShellFsResponse } from "@oh-my-pi/pi-natives";
import { shellOwnerInbox, sendShellOwner, type ShellOwnerMessage } from "./shell-owner-protocol";
import { claimOwnerFile, ensureOwnerPath, ownerRequestFile, readOwnerState, releaseOwnerFile, writeOwnerState } from "./shell-owner-store";
import { ShellOwnerRuns } from "./shell-owner-runs";
interface Handle { shell: Shell; options: ShellOptions }
interface Checkpoint { id: string; state: Buffer; options: ShellOptions }
/** Native handles never enter the agent host; its connection only subscribes to their work. */
export async function serveShellOwner(socketPath: string): Promise<void> {
 ensureOwnerPath(socketPath);
 const lock = `${socketPath}.lock`;
 if (!claimOwnerFile(lock, String(process.pid))) {
  const pid = Number(readFileSync(lock, "utf8")); let alive = true;
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; else throw error; }
  if (alive) throw new Error("Native shell owner already running");
  releaseOwnerFile(lock);
  if (!claimOwnerFile(lock, String(process.pid))) throw new Error("Native shell owner startup claimed concurrently");
 }
 try {
  const existing = lstatSync(socketPath, { throwIfNoEntry: false });
  if (existing) { if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("Unsafe native shell owner socket"); unlinkSync(socketPath); }
 } catch (error) { releaseOwnerFile(lock); throw error; }
 const handles = new Map<string, Handle>();
 const saved = readOwnerState<Checkpoint[]>(`${socketPath}.state`) ?? [];
 let connection: Socket | undefined;
 let holder: string | undefined;
 let closing = false;
 let idleTimer: ReturnType<typeof setTimeout> | undefined;
 let mutations: Promise<unknown> = Promise.resolve();
 const send = (message: ShellOwnerMessage): void => {
  if (!connection?.writable) return;
  try { sendShellOwner(connection, message); } catch (error) { connection.destroy(error as Error); }
 };
 const runs = new ShellOwnerRuns(socketPath, send);
 const sessionFilesystem = (id: string, filesystem: ShellOptions["filesystem"]): ShellOptions["filesystem"] => filesystem ? {
  nativeLocalPaths: filesystem.nativeLocalPaths,
  handler: async (_error: Error | null, request: ShellFsRequest): Promise<ShellFsResponse> => {
   // Session filesystem is selected only when no per-run filesystem replaces it.
   return await runs.sessionCallback(id, request) as ShellFsResponse;
  },
 } : undefined;
 for (const checkpoint of saved) handles.set(checkpoint.id, { options: checkpoint.options, shell: await Shell.restoreState(checkpoint.state, { ...checkpoint.options, filesystem: sessionFilesystem(checkpoint.id, checkpoint.options.filesystem) }) });
 const checkpoint = async (): Promise<boolean> => {
  if (runs.active || runs.callbackCount) return false;
  for (const handle of handles.values()) if (await handle.shell.liveBackgroundJobCount()) return false;
  const states: Checkpoint[] = [];
  for (const [id, handle] of handles) states.push({ id, options: handle.options, state: await handle.shell.exportState() });
  writeOwnerState(`${socketPath}.state`, states);
  return true;
 };
 const shutdown = (result?: ShellOwnerMessage): void => {
  closing = true; clearTimeout(idleTimer);
  server.close(); releaseOwnerFile(socketPath); releaseOwnerFile(lock);
  if (result) send(result);
  connection?.end();
 };
 const scheduleIdle = (): void => {
  clearTimeout(idleTimer); if (closing) return;
  idleTimer = setTimeout(() => {
   mutations = mutations.then(async () => { if (await checkpoint()) shutdown(); else scheduleIdle(); }).catch(error => { console.error(error); scheduleIdle(); });
  }, 1_000);
 };
 const execute = async (message: ShellOwnerMessage): Promise<void> => {
  clearTimeout(idleTimer);
  const args = message.args as Record<string, unknown> | undefined;
  const handle = message.shell === undefined ? undefined : handles.get(message.shell);
  if (message.op === "run" || message.op === "resume") {
   if (runs.subscribe(message)) return;
   if (!handle) throw new Error("Native shell handle not found");
   void runs.execute(message, handle.shell, scheduleIdle).catch(error => send({ id: message.id, op: "result", error: String(error) }));
   return;
  }
  const file = ownerRequestFile(socketPath, message.id);
  const previous = readOwnerState<ShellOwnerMessage>(file);
  if (previous) { send(previous); scheduleIdle(); return; }
  let value: unknown = true;
  switch (message.op) {
   case "create-root":
   case "create": {
    if (!message.shell) throw new Error("Shell identity missing");
    if (!handles.has(message.shell)) {
     const options = args as ShellOptions;
     if (options.process) throw new Error("Process-owned terminal shells cannot use the detached owner");
     handles.set(message.shell, { options, shell: new Shell({ ...options, filesystem: sessionFilesystem(message.shell, options.filesystem) }) });
    }
    break;
   }
   case "fork": {
    if (!handle || typeof args?.target !== "string") throw new Error("Native fork source or target missing");
    if (!handles.has(args.target)) handles.set(args.target, { shell: handle.shell.fork(), options: handle.options });
    break;
   }
   case "adopt": {
    const source = typeof args?.source === "string" ? handles.get(args.source) : undefined;
    if (!source || !handle) throw new Error("Native adopt handles missing");
    value = handle.shell.adopt(source.shell); break;
   }
   case "abort": if (!handle) throw new Error("Native shell handle missing"); await handle.shell.abort(); break;
   case "pids": value = handle?.shell.pids() ?? []; break;
   case "jobs": value = await handle?.shell.liveBackgroundJobCount() ?? 0; break;
   case "park": if (typeof args?.runId !== "string") throw new Error("Native run identity missing"); value = runs.park(args.runId); break;
   case "status": value = { pid: process.pid, uid: process.getuid?.(), callbacks: runs.callbackCount, active: runs.active, pids: [...handles.values()].flatMap(handle => handle.shell.pids()) }; break;
   case "checkpoint": if (!await checkpoint()) throw new Error("Native shell owner still has live work or callbacks"); break;
   case "release":
    if (runs.active || runs.callbackCount) throw new Error("Native shell owner has live work");
    releaseOwnerFile(`${socketPath}.state`); handles.clear(); break;
   case "close": for (const handle of handles.values()) await handle.shell.abort(); break;
   default: throw new Error(`Unsupported shell owner operation ${message.op}`);
  }
  const result = { id: message.id, op: "result", value };
  writeOwnerState(file, result);
  if (["checkpoint", "close", "release"].includes(message.op)) shutdown(result);
  else { send(result); scheduleIdle(); }
 };
 const server = createServer(socket => {
  let authenticated = false;
  const deadline = setTimeout(() => socket.destroy(), 5_000);
  socket.on("error", () => {});
  socket.once("close", () => { clearTimeout(deadline); if (connection === socket) { connection = undefined; holder = undefined; runs.disconnect(); scheduleIdle(); } });
  shellOwnerInbox(socket, message => {
   if (!authenticated) {
    const args = message.args as { uid?: number; clientId?: string } | undefined;
    if (message.op !== "hello" || args?.uid !== process.getuid?.() || !args?.clientId || (connection && !connection.destroyed && holder !== args.clientId)) { socket.destroy(); return; }
    if (connection && connection !== socket) connection.destroy();
    connection = socket; holder = args.clientId; authenticated = true; clearTimeout(deadline);
    send({ id: message.id, op: "hello", value: { pid: process.pid, uid: process.getuid?.() } });
    return;
   }
   if (message.op === "callback-result") { runs.answer(message); return; }
   mutations = mutations.then(() => execute(message)).catch(error => send({ id: message.id, op: "result", error: String(error) }));
  });
 });
 const listening = Promise.withResolvers<void>();
 server.once("error", listening.reject);
 server.listen(socketPath, () => { chmodSync(socketPath, 0o600); process.stdout.write("shell-owner-ready\n"); scheduleIdle(); listening.resolve(); });
 try { await listening.promise; } catch (error) { releaseOwnerFile(lock); throw error; }
}
