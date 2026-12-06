import * as fs from "node:fs";
import * as path from "node:path";
import { ptree } from "@oh-my-pi/pi-utils";
import type { BashResult } from "../exec/bash-executor";

export const DURABLE_BASH_ENTRY = "durable-bash-job";
export interface DurableBashRecord {
	sessionId: string;
	toolCallId: string;
	jobId: string;
	dir: string;
	command: string;
}
interface Observation extends DurableBashRecord {
	parked: boolean;
	detach(): void;
}
const observations = new Map<string, Observation>();

export function durableBashOwner(): string | undefined {
	return process.env.OMP_TERMINAL_PARK_MARKER ? process.env.OMP_JOBOWNER : undefined;
}

/** The job owner, not this process, enforces the absolute deadline and replay identity. */
export async function startDurableBash(script: string, record: Omit<DurableBashRecord, "dir">, cwd: string, env: Record<string, string>, deadline?: number, signal?: AbortSignal): Promise<DurableBashRecord> {
	const spawned = await ptree.exec([script, "spawn", record.sessionId, record.toolCallId, record.command], {
		cwd,
		env: { ...process.env, ...env, JOBS_ROOT: process.env.OMP_JOBS_ROOT, BROKER_SOCK: process.env.OMP_BROKER_SOCK, JOB_DELIVERY_OWNER: "live", JOB_DEADLINE_MS: String(deadline ?? 0) },
		allowNonZero: true,
		signal,
	});
	if (spawned.exitCode !== 0) throw new Error(spawned.stderr || "Durable job owner refused the command");
	const dir = spawned.stdout.trim().split("\n").at(-1);
	if (!dir) throw new Error("Durable job owner returned no job directory");
	return { ...record, dir };
}

async function readResult(dir: string): Promise<BashResult> {
	const file = await fs.promises.open(path.join(dir, "output"), "r");
	let output: string;
	let size: number;
	try {
		size = (await file.stat()).size;
		const bytes = Buffer.alloc(Math.min(size, 64 * 1024));
		const read = await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
		output = bytes.subarray(0, read.bytesRead).toString("utf8");
	} finally { await file.close(); }
	const done = JSON.parse(await fs.promises.readFile(path.join(dir, "done.json"), "utf8")) as { exit: number; timedOut?: boolean };
	const lines = output ? output.split("\n").length : 0;
	return { output, exitCode: done.exit, timedOut: done.timedOut === true, cancelled: false, truncated: size > 64 * 1024, totalBytes: size, totalLines: lines, outputLines: lines, outputBytes: Buffer.byteLength(output) };
}

/** Observe every directory event, then reconcile authoritative state; atomic rename filenames are not portable. */
export function observeDurableBash(script: string, record: DurableBashRecord, signal: AbortSignal, onOutput?: (text: string) => void): Promise<BashResult> {
	return new Promise((resolve, reject) => {
		let checking = false;
		let dirty = false;
		let closed = false;
		const cleanup = () => { closed = true; watcher.close(); signal.removeEventListener("abort", abort); observations.delete(record.jobId); };
		const abort = () => {
			if (observation.parked) { cleanup(); reject(new Error("Durable job handed to terminal holder")); return; }
			void ptree.exec([script, "kill", record.sessionId, record.toolCallId], { env: { ...process.env, JOBS_ROOT: process.env.OMP_JOBS_ROOT }, allowNonZero: true }).catch(error => { cleanup(); reject(error); });
		};
		const check = async () => {
			if (closed || observation.parked) return;
			if (checking) { dirty = true; return; }
			checking = true;
			try {
				do {
					dirty = false;
					if (fs.existsSync(path.join(record.dir, "done.json"))) {
						const result = await readResult(record.dir);
						if (closed || observation.parked) return;
						cleanup(); resolve({ ...result, cancelled: signal.aborted && !result.timedOut }); return;
					}
					if (onOutput) {
						const file = await fs.promises.open(path.join(record.dir, "output"), "r");
						try {
							const size = (await file.stat()).size;
							const bytes = Buffer.alloc(Math.min(size, 64 * 1024));
							const read = await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
							onOutput(bytes.subarray(0, read.bytesRead).toString("utf8"));
						} finally { await file.close(); }
					}
				} while (dirty && !closed);
			} catch (error) { cleanup(); reject(error); }
			finally { checking = false; }
		};
		const watcher = fs.watch(record.dir, () => void check());
		watcher.on("error", error => { cleanup(); reject(error); });
		const observation: Observation = { ...record, parked: false, detach: () => { observation.parked = true; watcher.close(); } };
		observations.set(record.jobId, observation);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		// Read after watch registration covers completion before the watcher opens.
		void check();
	});
}

/** Only a single durable job can use the existing terminal holder's single-key protocol. */
export function parkableDurableBash(sessionId: string): DurableBashRecord | undefined {
	const jobs = [...observations.values()].filter(job => job.sessionId === sessionId && !job.parked);
	return jobs.length === 1 && !fs.existsSync(path.join(jobs[0]!.dir, "done.json")) ? jobs[0] : undefined;
}

export function parkDurableBash(sessionId: string, toolCallId: string): boolean {
	const job = parkableDurableBash(sessionId);
	const observation = job ? observations.get(job.jobId) : undefined;
	if (!observation || observation.toolCallId !== toolCallId) return false;
	observation.detach();
	// Release the live-owner claim so the broker's own trigger owns the one delivery.
	fs.rmSync(path.join(job!.dir, "claimed"), { force: true });
	return true;
}

/** Replay never re-executes the command. One native delivery or broker trigger owns the completion. */
export async function recoverDurableBash(record: DurableBashRecord): Promise<string | undefined> {
	if (!fs.existsSync(path.join(record.dir, "done.json"))) return undefined;
	try { fs.closeSync(fs.openSync(path.join(record.dir, "claimed"), "wx")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined; throw error; }
	const result = await readResult(record.dir);
	return `${result.output}\n[${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}]`;
}
