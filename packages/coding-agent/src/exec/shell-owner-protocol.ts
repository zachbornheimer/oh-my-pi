import type { Socket } from "node:net";
import type { PipeStreamChunk, PipeStreamInfo } from "@oh-my-pi/pi-natives";

export interface ShellOwnerStreamSnapshot { info: PipeStreamInfo; chunk: PipeStreamChunk | null }
export interface ShellOwnerJob {
 sessionId: string; toolCallId: string; jobId: string; command: string;
 cwd?: string; sessionEnv?: Record<string, string>; timeoutMs?: number; deadline?: number;
 approvalTier?: string; foreground?: boolean;
}
export interface ShellOwnerRecord extends ShellOwnerJob { socketPath: string; runId: string; shell: string; dir: string; holderDir?: string }
export const SHELL_OWNER_ENTRY = "native-shell-owner-job";
/** IDs are opaque UUIDs, never connection-local counters. */
export interface ShellOwnerMessage {
 id: string; op: string; shell?: string; args?: unknown; value?: unknown; error?: string;
 sequence?: number;
}
export const SHELL_OWNER_FRAME_BYTES = 16 * 1024 * 1024;
const tag = "$ompShellWire";
/** Preserve native byte arrays and 64-bit filesystem offsets at the process boundary. */
export function encodeShellOwner(value: unknown): string {
 return JSON.stringify(value, function(key, encoded) {
  const original = key === "" ? value : this[key];
  if (typeof original === "bigint") return { [tag]: "bigint", value: original.toString() };
  if (original instanceof Float32Array) return { [tag]: "float32", value: Buffer.from(original.buffer, original.byteOffset, original.byteLength).toString("base64") };
  if (original instanceof Uint8Array) return { [tag]: "bytes", value: Buffer.from(original.buffer, original.byteOffset, original.byteLength).toString("base64") };
  return encoded;
 });
}
export function decodeShellOwner<T>(text: string): T {
 return JSON.parse(text, (_key, value) => {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, tag)) return value;
  if (value[tag] === "bigint") return BigInt(value.value);
  if (value[tag] === "bytes") return Buffer.from(value.value, "base64");
  if (value[tag] === "float32") { const bytes = Buffer.from(value.value, "base64"); return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); }
  throw new Error("Unsupported shell owner wire value");
 }) as T;
}
export function shellOwnerInbox(socket: Socket, receive: (message: ShellOwnerMessage) => void): void {
 let pending = "";
 socket.setEncoding("utf8");
 socket.on("data", (chunk: string) => {
  pending += chunk;
  let newline: number;
  while ((newline = pending.indexOf("\n")) >= 0) {
   const frame = pending.slice(0, newline); pending = pending.slice(newline + 1);
   if (Buffer.byteLength(frame) > SHELL_OWNER_FRAME_BYTES) { socket.destroy(new Error("Shell owner frame exceeded limit")); return; }
   try {
    const message = decodeShellOwner<ShellOwnerMessage>(frame);
    if (!message || typeof message.id !== "string" || typeof message.op !== "string") throw new Error("Invalid shell owner message");
    receive(message);
   } catch (error) { socket.destroy(error instanceof Error ? error : new Error(String(error))); return; }
  }
  if (Buffer.byteLength(pending) > SHELL_OWNER_FRAME_BYTES) socket.destroy(new Error("Shell owner frame exceeded limit"));
 });
}
export function sendShellOwner(socket: Socket, message: ShellOwnerMessage): void {
 const frame = encodeShellOwner(message) + "\n";
 if (Buffer.byteLength(frame) > SHELL_OWNER_FRAME_BYTES || socket.writableLength > SHELL_OWNER_FRAME_BYTES) throw new Error("Shell owner channel capacity exceeded");
 socket.write(frame);
}
