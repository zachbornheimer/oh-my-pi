import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PipeStreams, RunTrace, type Shell, type ShellRunOptions, type ShellRunResult, type ShellFsRequest, type ShellFsResponse, type ShellSpeechRequest, type ShellSpeechResponse } from "@oh-my-pi/pi-natives";
import { type ShellOwnerMessage, type ShellOwnerRecord, type ShellOwnerJob, type ShellOwnerStreamSnapshot } from "./shell-owner-protocol";
import { claimOwnerFile, ownerRequestFile, readOwnerState, releaseOwnerFile, writeOwnerState } from "./shell-owner-store";
import { registerOwnerJob, wakeOwnerToolFifo, wakeShellOwnerHost } from "./shell-owner-wake";
interface RunState {
 request: ShellOwnerMessage; record?: ShellOwnerRecord; chunks: Array<{sequence: number; value: string}>; bytes: number; sequence: number;
 terminal?: ShellOwnerMessage; running: boolean; parked: boolean; streams?: ShellOwnerStreamSnapshot[]; trace?: unknown;
}
interface Callback { run: string; message: ShellOwnerMessage; resolve(value: unknown): void; reject(error: Error): void }
/** Owns run identity, callback rendezvous, bounded replay, and the one delivery claim. */
export class ShellOwnerRuns {
 readonly runs = new Map<string, RunState>();
 readonly callbacks = new Map<string, Callback>();
 constructor(private readonly path: string, private readonly send: (message: ShellOwnerMessage) => void) {}
 get active(): boolean { return [...this.runs.values()].some(run => run.running); }
 get callbackCount(): number { return this.callbacks.size; }
 private store(run: RunState): void { writeOwnerState(ownerRequestFile(this.path, run.request.id), run); }
 disconnect(): void {
  for (const run of this.runs.values()) if (run.running && run.record && !run.parked) {
   run.parked = true; releaseOwnerFile(join(run.record.dir, "native-claim")); this.store(run);
   if ([...this.callbacks.values()].some(callback => callback.run === run.request.id)) void wakeShellOwnerHost(run.record, "Native shell needs its host capabilities").catch(error => console.error(error));
  }
 }
 replayCallbacks(): void { for (const callback of this.callbacks.values()) this.send(callback.message); }
 answer(message: ShellOwnerMessage): void {
  const callback = this.callbacks.get(message.id); if (!callback) return;
  this.callbacks.delete(message.id);
  if (message.error) callback.reject(new Error(message.error)); else callback.resolve(message.value);
 }
 sessionCallback(shell: string, request: ShellFsRequest): Promise<unknown> {
  const run = [...this.runs.values()].find(run => run.running && run.request.shell === shell);
  if (!run) return Promise.reject(new Error("Native session callback has no active run"));
  return this.callback(run, "filesystem", request);
 }
 private callback(run: RunState, kind: "filesystem" | "speech", request: unknown): Promise<unknown> {
  const waiting = Promise.withResolvers<unknown>();
  const message = { id: randomUUID(), op: "callback", args: { run: run.request.id, shell: run.request.shell, kind, request } };
  this.callbacks.set(message.id, { ...waiting, run: run.request.id, message });
  if (!run.parked) this.send(message);
  if (run.parked && run.record) void wakeShellOwnerHost(run.record, "Native shell needs its host capabilities").catch(error => console.error(error));
  return waiting.promise;
 }
 park(id: string): boolean {
  const run = this.runs.get(id);
  if (!run?.running || !run.record || [...this.callbacks.values()].some(callback => callback.run === id)) return false;
  run.parked = true; this.store(run);
  releaseOwnerFile(join(run.record.dir, "native-claim"));
  return true;
 }
 private publish(run: RunState, after = 0): void {
  if (run.record) this.send({ id: run.request.id, op: "registered", value: run.record });
  for (const chunk of run.chunks) if (chunk.sequence > after) this.send({ id: run.request.id, op: "chunk", ...chunk });
  if (run.trace) this.send({ id: run.request.id, op: "trace", value: run.trace });
  if (run.streams) this.send({ id: run.request.id, op: "streams", value: run.streams });
  if (run.terminal) this.send(run.terminal);
 }
 subscribe(message: ShellOwnerMessage): boolean {
  let run = this.runs.get(message.id);
  if (!run) {
   run = readOwnerState<RunState>(ownerRequestFile(this.path, message.id));
   if (run) {
    if (run.running && !run.terminal) throw new Error("Native shell owner was lost while the command ran; refusing to reexecute it");
    this.runs.set(message.id, run);
   }
  }
  if (!run) return false;
  if (run.request.shell !== message.shell) throw new Error("Shell owner run identity belongs to another shell");
  const previousArgs = run.request.args as { command: string; job?: ShellOwnerJob };
  const incomingArgs = message.args as { command: string; job?: ShellOwnerJob };
  if (message.op === "run" && previousArgs.command !== incomingArgs.command) throw new Error(`Shell owner run identity conflicts: ${message.id}; old ${previousArgs.job?.jobId}:${previousArgs.command}; new ${incomingArgs.job?.jobId}:${incomingArgs.command}`);
  if (run.record && run.parked) {
   if (!claimOwnerFile(join(run.record.dir, "native-claim"), "native-host")) throw new Error("Native shell completion already claimed");
   run.parked = false; this.store(run);
  }
  this.publish(run, message.sequence); this.replayCallbacks();
  return true;
 }
 async execute(message: ShellOwnerMessage, shell: Shell, idle: () => void): Promise<void> {
  if (this.subscribe(message)) return;
  if (message.op === "resume") throw new Error("Native shell run not found; refusing to replay the command");
  const args = message.args as ShellRunOptions & { job?: ShellOwnerJob; filesystem?: {nativeLocalPaths?: boolean}; speech?: boolean; streams?: boolean; trace?: boolean };
  const run: RunState = { request: message, chunks: [], bytes: 0, sequence: 0, running: true, parked: false };
  if (args.job) {
   run.record = registerOwnerJob(this.path, message.shell!, message.id, args.job);
   claimOwnerFile(join(run.record.dir, "claimed"), "native-shell-owner");
   if (!claimOwnerFile(join(run.record.dir, "native-claim"), "native-host")) throw new Error("Native shell job identity already claimed");
  }
  this.runs.set(message.id, run); this.store(run); this.publish(run);
  const { job, filesystem, speech, streams, trace, ...options } = args;
  const nativeTrace = trace ? new RunTrace(options.command) : undefined;
  const nativeStreams = streams ? new PipeStreams() : undefined;
  let traceVersion = -1;
  const observe = () => {
   this.send({ id: message.id, shell: message.shell, op: "pids", value: shell.pids() });
   if (nativeTrace && nativeTrace.version() !== traceVersion) { traceVersion = nativeTrace.version(); run.trace = JSON.parse(nativeTrace.snapshot()); this.send({ id: message.id, op: "trace", value: run.trace }); }
   if (nativeStreams) { run.streams = nativeStreams.list().map(info => ({ info, chunk: nativeStreams.read(info.id) })); this.send({ id: message.id, op: "streams", value: run.streams }); }
  };
  const observations = setInterval(observe, 80);
  // Native timeout and this watchdog both belong to the independent process, never the sleeping host.
  const deadline = job?.deadline ?? (options.timeoutMs ? Date.now() + options.timeoutMs : undefined);
  const watchdog = deadline ? setTimeout(() => { void shell.abort(); }, Math.max(0, deadline - Date.now()) + 5_000) : undefined;
  try {
   const result = await shell.run({ ...options,
    timeoutMs: deadline ? Math.max(1, deadline - Date.now()) : options.timeoutMs,
    filesystem: filesystem ? { nativeLocalPaths: filesystem.nativeLocalPaths, handler: (_error: Error | null, request: ShellFsRequest) => this.callback(run, "filesystem", request) as Promise<ShellFsResponse> } : undefined,
    speech: speech ? { handler: (_error: Error | null, request: ShellSpeechRequest) => this.callback(run, "speech", request) as Promise<ShellSpeechResponse> } : undefined,
    trace: nativeTrace, streams: nativeStreams,
   }, (error, value) => {
    if (error) return;
    const chunk = { sequence: ++run.sequence, value }; run.chunks.push(chunk); run.bytes += Buffer.byteLength(value);
    while (run.bytes > 1024 * 1024 && run.chunks.length > 1) run.bytes -= Buffer.byteLength(run.chunks.shift()!.value);
    if (run.record) appendFileSync(join(run.record.dir, "output"), value, { mode: 0o600 });
    this.send({ id: message.id, op: "chunk", ...chunk });
   });
   run.terminal = { id: message.id, op: "result", value: result };
  } catch (error) { run.terminal = { id: message.id, op: "result", error: String(error) }; }
  finally { clearInterval(observations); clearTimeout(watchdog); observe(); run.running = false; }
  this.store(run);
  if (run.record) {
   const result = run.terminal!.value as ShellRunResult | undefined;
   writeOwnerState(join(run.record.dir, "done.json"), { sessionId: run.record.sessionId, toolCallId: run.record.toolCallId, exit: result?.exitCode ?? 1, timedOut: result?.timedOut, nativeOwner: true });
   wakeOwnerToolFifo(run.record);
   if (run.parked) void wakeShellOwnerHost(run.record, "Native shell job completed; resume its durable result").catch(error => console.error(error));
  }
  if (!run.parked) this.send(run.terminal!);
  idle();
 }
}
