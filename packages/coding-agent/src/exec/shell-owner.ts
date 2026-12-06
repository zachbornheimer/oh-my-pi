import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import type { ShellOptions, ShellRunOptions, ShellRunResult } from "@oh-my-pi/pi-natives";
import { resolveWorkerSpawnCmd } from "../subprocess/worker-client";
import { shellOwnerInbox, sendShellOwner, type ShellOwnerMessage, type ShellOwnerJob, type ShellOwnerRecord, type ShellOwnerStreamSnapshot } from "./shell-owner-protocol";
import { ensureOwnerPath } from "./shell-owner-store";
export type { ShellOwnerRecord, ShellOwnerJob, ShellOwnerStreamSnapshot } from "./shell-owner-protocol";
const owners = new Map<string, ShellOwner>();
const jobs = new Map<string, { owner: ShellOwner; record: ShellOwnerRecord; parked: boolean; callbacks: number; done: boolean }>();
export function getSessionShellOwner(sessionId: string): ShellOwner {
 let owner = owners.get(sessionId);
 if (!owner) {
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  owner = new ShellOwner(join(homedir(), ".local", "state", "omp-shell", key, "owner.sock")); owners.set(sessionId, owner);
 }
 return owner;
}
export async function releaseSessionShellOwner(sessionId: string): Promise<void> {
 const owner = owners.get(sessionId); if (!owner) return;
 owner.rotateRoots();
}
export function shellOwnerRunId(sessionId: string, jobId: string): string | undefined {
 return [...jobs.values()].findLast(job => job.record.sessionId === sessionId && job.record.jobId === jobId)?.record.runId;
}
export function getParkableShellOwnerJob(sessionId: string): ShellOwnerRecord | undefined {
 const available = [...jobs.values()].filter(job => job.record.sessionId === sessionId && !job.parked && !job.done);
 return available.length === 1 && !available[0]!.callbacks ? available[0]!.record : undefined;
}
export async function parkShellOwnerJob(sessionId: string, toolCallId: string): Promise<boolean> {
 const record = getParkableShellOwnerJob(sessionId);
 if (!record || record.toolCallId !== toolCallId) return false;
 const job = jobs.get(record.runId)!;
 const parked = Boolean(await job.owner.request("park", record.shell, { runId: record.runId }));
 if (parked) job.parked = true;
 return parked;
}
interface Pending {
 message: ShellOwnerMessage; resolve(value: unknown): void; reject(error: Error): void;
 chunk?: (error: Error | null, value: string) => void; options?: ShellRunOptions;
 onTrace?: (trace: ShellTrace) => void; onStreams?: (streams: ShellOwnerStreamSnapshot[]) => void; sequence: number;
}
/** One authenticated, reconnectable transport for a session's native shell handles. */
export class ShellOwner {
 private socket?: Socket;
 private opening?: Promise<void>;
 private readonly clientId = randomUUID();
 private readonly pending = new Map<string, Pending>();
 private readonly callbacks = new Map<string, Promise<ShellOwnerMessage>>();
 private readonly shellOptions = new Map<string, ShellOptions>();
 readonly observedPids = new Map<string, number[]>();
 private generation = "";
 rotateRoots(): void { this.generation = randomUUID(); }
 private queue: Promise<unknown> = Promise.resolve();
 constructor(readonly path: string) {}
 private async attach(): Promise<void> {
  const ready = Promise.withResolvers<void>(); const socket = connect(this.path);
  socket.once("error", ready.reject);
  socket.once("connect", () => {
   this.socket = socket;
   shellOwnerInbox(socket, message => this.receive(message));
   socket.on("error", () => {});
   socket.once("close", () => {
    if (this.socket !== socket) return;
    this.socket = undefined; this.opening = undefined;
    if (this.pending.size) void this.reconnect();
   });
   ready.resolve();
  });
  await ready.promise;
  sendShellOwner(socket, { id: this.clientId, op: "hello", args: { clientId: this.clientId, uid: process.getuid?.() } });
  for (const pending of this.pending.values()) sendShellOwner(socket, { ...pending.message, sequence: pending.sequence });
 }
 private async reconnect(): Promise<void> {
  try { await this.open(); } catch (error) { for (const pending of this.pending.values()) pending.reject(error as Error); this.pending.clear(); }
 }
 private open(): Promise<void> {
  return this.opening ??= this.start().catch(error => { this.opening = undefined; throw error; });
 }
 private async start(): Promise<void> {
  ensureOwnerPath(this.path);
  try { await this.attach(); return; }
  catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  const command = resolveWorkerSpawnCmd("__omp_worker_shell_owner", { sameBuild: true });
  const [executable, ...argv] = command.cmd;
  const child = spawn(executable!, [...argv, this.path], { cwd: command.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const ready = Promise.withResolvers<void>(); let stderr = "";
  const timer = setTimeout(() => ready.reject(new Error("Shell owner startup deadline exceeded")), 30_000);
  child.once("error", ready.reject);
  child.once("exit", code => ready.reject(new Error(`Shell owner exited during startup: ${code}: ${stderr}`)));
  child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
  child.stdout!.on("data", chunk => { if (String(chunk).includes("shell-owner-ready")) ready.resolve(); });
  try { await ready.promise; await this.attach(); }
  finally { clearTimeout(timer); child.unref(); child.stdout!.destroy(); child.stderr!.destroy(); }
 }
 private receive(message: ShellOwnerMessage): void {
  if (message.op === "callback") { this.respondCallback(message); return; }
  if (message.op === "hello") return;
  if (message.op === "pids") { this.observedPids.set(message.shell!, message.value as number[]); return; }
  const pending = this.pending.get(message.id); if (!pending) return;
  if (message.op === "trace") { pending.onTrace?.(message.value as ShellTrace); return; }
  if (message.op === "streams") { pending.onStreams?.(message.value as ShellOwnerStreamSnapshot[]); return; }
  if (message.op === "registered") {
   const record = message.value as ShellOwnerRecord;
   jobs.set(record.runId, { owner: this, record, parked: false, done: false, callbacks: 0 }); return;
  }
  if (message.op === "chunk") {
   if ((message.sequence ?? 0) > pending.sequence) { pending.sequence = message.sequence!; pending.chunk?.(null, String(message.value)); }
   return;
  }
  const job = jobs.get(message.id); if (job) job.done = true;
  this.pending.delete(message.id);
  if (!message.error && ["checkpoint", "close", "release"].includes(pending.message.op)) {
   const socket = this.socket; this.socket = undefined; this.opening = undefined; socket?.destroy();
  }
  if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.value);
 }
 private respondCallback(message: ShellOwnerMessage): void {
  const args = message.args as { run: string; request: unknown; kind: "speech" | "filesystem"; shell: string };
  let answer = this.callbacks.get(message.id);
  if (!answer) {
   const run = this.pending.get(args.run);
   const handler = args.kind === "speech" ? run?.options?.speech?.handler : run?.options?.filesystem?.handler ?? this.shellOptions.get(args.shell)?.filesystem?.handler;
   if (!handler) return; // Host will register reconstructed capabilities before callbacks are replayed.
   const job = jobs.get(args.run); if (job) job.callbacks++;
   answer = Promise.resolve().then<unknown>(() => handler(null, args.request as never)).then(
    value => ({ id: message.id, op: "callback-result", value }),
    error => ({ id: message.id, op: "callback-result", error: String(error) }),
   ).finally(() => { if (job) job.callbacks--; });
   this.callbacks.set(message.id, answer);
  }
  void answer.then(response => { if (this.socket?.writable) sendShellOwner(this.socket, response); });
 }
 request(op: string, shell?: string, args?: unknown, options?: ShellRunOptions, chunk?: Pending["chunk"], onTrace?: Pending["onTrace"], onStreams?: Pending["onStreams"], id: string = randomUUID()): Promise<unknown> {
  const waiting = Promise.withResolvers<unknown>();
  const message = { id, op, shell, args };
  const sent = this.queue.then(async () => {
   await this.open(); this.pending.set(id, { ...waiting, message, options, chunk, onTrace, onStreams, sequence: 0 });
   sendShellOwner(this.socket!, message);
  });
  this.queue = sent.catch(() => {});
  void sent.catch(error => { this.pending.delete(id); waiting.reject(error); });
  return waiting.promise;
 }
 createRoot(sessionKey: string, options: ShellOptions): ShellOwnerProxy {
  return this.createHandle(createHash("sha256").update(sessionKey + this.generation).digest("hex"), options);
 }
 create(options: ShellOptions): ShellOwnerProxy { return this.createHandle(randomUUID(), options); }
 private createHandle(id: string, options: ShellOptions): ShellOwnerProxy {
  this.shellOptions.set(id, options);
  const { filesystem, ...native } = options;
  return new ShellOwnerProxy(this, id, () => this.request("create-root", id, { ...native, filesystem: filesystem ? { nativeLocalPaths: filesystem.nativeLocalPaths } : undefined }));
 }
 fork(source: string, initialize: () => Promise<unknown>): ShellOwnerProxy {
  const id = randomUUID(); this.shellOptions.set(id, this.shellOptions.get(source) ?? {});
  return new ShellOwnerProxy(this, id, async () => { await initialize(); return this.request("fork", source, { target: id }); });
 }
 resume(record: ShellOwnerRecord): ShellOwnerProxy {
  if (record.socketPath !== this.path) return new ShellOwner(record.socketPath).resume(record);
  const proxy = new ShellOwnerProxy(this, record.shell, async () => {}, record); proxy.bindJob(record); return proxy;
 }
}
export class ShellOwnerProxy {
 private activeRun?: string;
 private job?: ShellOwnerJob;
 private initialized?: Promise<unknown>;
 constructor(private readonly owner: ShellOwner, readonly id: string, private readonly initialize: () => Promise<unknown> = async () => {}, private readonly resumed?: ShellOwnerRecord) {}
 private get ready(): Promise<unknown> { return this.initialized ??= this.initialize(); }
 bindJob(job: ShellOwnerJob): void { this.job = job; }
 fork(): ShellOwnerProxy { return this.owner.fork(this.id, () => this.ready); }
 async adopt(fork: ShellOwnerProxy): Promise<boolean> { await Promise.all([this.ready, fork.ready]); return Boolean(await this.owner.request("adopt", this.id, { source: fork.id })); }
 async abort(): Promise<void> {
  if (this.activeRun && jobs.get(this.activeRun)?.parked) return;
  await this.ready; await this.owner.request("abort", this.id);
 }
 async liveBackgroundJobCount(): Promise<number> { await this.ready; return Number(await this.owner.request("jobs", this.id)); }
 async pids(): Promise<number[]> { await this.ready; return await this.owner.request("pids", this.id) as number[]; }
 cachedPids(): number[] { return this.owner.observedPids.get(this.id) ?? []; }
 async run(options: ShellRunOptions, chunk?: Pending["chunk"], onTrace?: Pending["onTrace"], onStreams?: Pending["onStreams"]): Promise<ShellRunResult> {
  await this.ready;
  const { signal, filesystem, speech, streams, trace, ...serializable } = options;
  const job = this.job; this.job = undefined;
  const id = this.resumed?.runId ?? randomUUID();
  this.activeRun = id;
  const abort = () => { void this.abort(); }; const cancellation = signal as AbortSignal | undefined;
  cancellation?.addEventListener("abort", abort, { once: true });
  try {
   const run = this.owner.request(this.resumed ? "resume" : "run", this.id, { ...serializable, job, filesystem: filesystem ? { nativeLocalPaths: filesystem.nativeLocalPaths } : undefined, speech: Boolean(speech), streams: Boolean(streams || onStreams), trace: Boolean(trace || onTrace) }, options, chunk, onTrace, onStreams, id);
   if (cancellation?.aborted) abort();
   return await run as ShellRunResult;
  } finally { cancellation?.removeEventListener("abort", abort); }
 }
}
