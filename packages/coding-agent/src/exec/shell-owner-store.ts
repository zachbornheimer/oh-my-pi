import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { decodeShellOwner, encodeShellOwner } from "./shell-owner-protocol";

export function privateOwnerDirectory(path: string): void {
 mkdirSync(path, { recursive: true, mode: 0o700 });
 const stat = statSync(path);
 if (stat.uid !== process.getuid?.() || !stat.isDirectory()) throw new Error("Shell owner directory belongs to another identity");
 chmodSync(path, 0o700);
}
export function writeOwnerState(path: string, value: unknown): void {
 const temporary = `${path}.${process.pid}.tmp`;
 const fd = openSync(temporary, "w", 0o600);
 try { writeFileSync(fd, encodeShellOwner(value)); } finally { closeSync(fd); }
 renameSync(temporary, path);
}
export function readOwnerState<T>(path: string): T | undefined {
 return existsSync(path) ? decodeShellOwner<T>(readFileSync(path, "utf8")) : undefined;
}
/** Exclusive file claims arbitrate live delivery against terminal/broker recovery. */
export function claimOwnerFile(path: string, value: string): boolean {
 try { const fd = openSync(path, "wx", 0o600); try { writeFileSync(fd, value); } finally { closeSync(fd); } return true; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
}
export function releaseOwnerFile(path: string): void { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
export function ownerRequestFile(socket: string, id: string): string {
 if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid shell owner request identity");
 return `${socket}.request-${id}`;
}
export function ensureOwnerPath(socket: string): void { privateOwnerDirectory(dirname(socket)); }
