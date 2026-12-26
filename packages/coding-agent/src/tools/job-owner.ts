import * as fs from "node:fs";
import * as path from "node:path";
import { ptree } from "@oh-my-pi/pi-utils";
import type { BashResult } from "../exec/bash-executor";
import type { ParkedJobOutcome } from "../session/exit-diagnostics";

/** Env var naming the broker's `jobowner.sh`. Unset: detached bash calls run under omp's own daemon broker. */
export const JOB_OWNER_ENV = "OMP_JOBOWNER";
/** Env var naming the session broker's unix socket; the job owner sends `TOOL <session> <call>` there on exit. */
export const JOB_OWNER_BROKER_SOCK_ENV = "OMP_BROKER_SOCK";
/** Env var overriding the job owner's `JOBS_ROOT`; unset keeps the owner's own default. */
export const JOB_OWNER_JOBS_ROOT_ENV = "OMP_JOBS_ROOT";

/** A broker-side job owner: a program that runs a command so it outlives this process and wakes the session on exit. */
export interface BrokerJobOwner {
	script: string;
	brokerSocket?: string;
	jobsRoot?: string;
}

export interface BrokerJobSpawn {
	/** The parked session the exit wakes. */
	sessionId: string;
	/** The idempotency key: the same call spawned twice is the same job. */
	toolCallId: string;
	/** Storage key for this job; defaults to the tool call id. A fresh key per call keeps reused tool-call ids apart. */
	key?: string;
	command: string;
	cwd: string;
	env: Record<string, string>;
	signal?: AbortSignal;
}

/** The configured job owner, or undefined when this session does not hand jobs to a broker. */
export function brokerJobOwner(env: Record<string, string | undefined>): BrokerJobOwner | undefined {
	const script = env[JOB_OWNER_ENV];
	if (!script) return undefined;
	const brokerSocket = env[JOB_OWNER_BROKER_SOCK_ENV];
	const jobsRoot = env[JOB_OWNER_JOBS_ROOT_ENV];
	return {
		script,
		...(brokerSocket ? { brokerSocket } : {}),
		...(jobsRoot ? { jobsRoot } : {}),
	};
}

function ownerEnv(owner: BrokerJobOwner): Record<string, string | undefined> {
	return {
		...Bun.env,
		...(owner.brokerSocket ? { BROKER_SOCK: owner.brokerSocket } : {}),
		...(owner.jobsRoot ? { JOBS_ROOT: owner.jobsRoot } : {}),
	};
}

/**
 * Start a command under the job owner and return its job directory. The command is one argv word and never
 * passes through a shell here, so a command string cannot add arguments to the owner.
 */
export async function spawnBrokerJob(owner: BrokerJobOwner, job: BrokerJobSpawn): Promise<{ dir: string }> {
	const result = await ptree.exec([owner.script, "spawn", job.sessionId, job.key ?? job.toolCallId, job.command], {
		cwd: job.cwd,
		env: { ...ownerEnv(owner), ...job.env },
		allowNonZero: true,
		signal: job.signal,
	});
	if (result.exitCode !== 0) {
		const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
		throw new Error(`job owner refused the job: ${reason}`);
	}
	const dir = result.stdout.trim().split("\n").at(-1) ?? "";
	if (!dir) throw new Error("job owner started the job but printed no job directory");
	return { dir };
}

/**
 * A foreground command the job owner can outlive. While it waits, the terminal extension may park the
 * session: the wait detaches without cancelling the job, and a fresh process claims the result on resume.
 */
interface ForegroundJob {
	sessionId: string;
	toolCallId: string;
	/** Storage key the owner knows the job by (unique per invocation, unlike a reused provider call id). */
	key: string;
	dir: string;
	parked: boolean;
	detach: () => void;
	release: () => void;
}

/** What a restored parked bash call needs to rebuild an ordinary-looking result. */
export interface ParkedJobMeta {
	command: string;
	cwd: string;
	timeoutSec?: number;
	requestedTimeoutSec?: number;
	notices?: readonly string[];
	startedAt?: number;
}

export const PARKED_JOB_META_FILE = "parked.json";

const foregroundJobs = new Set<ForegroundJob>();

/** The sole foreground job waiting in this session, if it can be detached for parking. */
export function parkableBrokerJob(sessionId: string): ForegroundJob | undefined {
	const jobs = [...foregroundJobs].filter(job => job.sessionId === sessionId);
	return jobs.length === 1 ? jobs[0] : undefined;
}

/**
 * Detach a foreground wait without cancelling its job. The wait keeps its process alive until shutdown;
 * the job owner completes the job and wakes the resumed session. Returns false when the call already settled.
 */
export function parkBrokerJob(sessionId: string, toolCallId: string): boolean {
	const job = parkableBrokerJob(sessionId);
	if (!job || job.toolCallId !== toolCallId || job.parked || fs.existsSync(path.join(job.dir, "done.json"))) {
		return false;
	}
	job.parked = true;
	job.detach();
	return true;
}

/** The directory of this session's sole foreground job, when it is the given call. */
export function parkedBrokerJobDir(sessionId: string, toolCallId: string): string | undefined {
	const job = parkableBrokerJob(sessionId);
	return job && job.toolCallId === toolCallId ? job.dir : undefined;
}

/** Whether this session's sole foreground job has been detached for a park that is now shutting down. */
export function brokerSessionParked(sessionId: string): boolean {
	return parkableBrokerJob(sessionId)?.parked === true;
}

/** Let a disposing session release a detached wait, so its tool call does not hang the shutdown. */
export function releaseParkedBrokerWait(sessionId: string): void {
	for (const job of foregroundJobs) {
		if (job.sessionId === sessionId && job.parked) job.release();
	}
}

async function outputTail(dir: string): Promise<{ output: string; bytes: number }> {
	const file = await fs.promises.open(path.join(dir, "output"), "r");
	try {
		const size = (await file.stat()).size;
		const bytes = Buffer.alloc(Math.min(size, 64 * 1024));
		const read = await file.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length));
		return { output: bytes.subarray(0, read.bytesRead).toString("utf8"), bytes: size };
	} finally {
		await file.close();
	}
}

/**
 * Read a settled job's result. The `claimed` file records that the broker already offered the result as a
 * wake prompt, but it is not the transcript's exactly-once token: filling is idempotent on the session
 * branch, so a job the broker claimed still answers its parked call exactly once on resume.
 */
export async function claimBrokerOutcome(
	dir: string,
): Promise<(ParkedJobOutcome & { interrupted: boolean }) | undefined> {
	if (!fs.existsSync(path.join(dir, "done.json"))) return undefined;
	const { output } = await outputTail(dir);
	const raw = (await fs.promises.readFile(path.join(dir, "exit"), "utf8")).trim();
	const interrupted = raw === "130" || raw === "143" || raw === "killed";
	const exitCode = raw === "killed" ? undefined : Number(raw);
	try {
		await (await fs.promises.open(path.join(dir, "claimed"), "wx")).close();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return {
		text: `${output}\n[${interrupted ? "interrupted" : `exit code ${raw}`}]`,
		isError: raw !== "0",
		interrupted,
		dir,
		...(exitCode !== undefined && Number.isFinite(exitCode) ? { exitCode } : {}),
	};
}

/** Record what the resumed process needs to rebuild this call's ordinary bash result. */
export async function writeBrokerJobMeta(dir: string, meta: ParkedJobMeta): Promise<void> {
	await fs.promises.writeFile(path.join(dir, PARKED_JOB_META_FILE), JSON.stringify(meta));
}

/** Read the metadata written at spawn, or undefined when a job predates it or it is unreadable. */
export async function readBrokerJobMeta(dir: string): Promise<ParkedJobMeta | undefined> {
	try {
		const parsed = JSON.parse(await fs.promises.readFile(path.join(dir, PARKED_JOB_META_FILE), "utf8"));
		return parsed && typeof parsed === "object" ? (parsed as ParkedJobMeta) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Wait for a broker job without polling: directory events cover atomic done.json renames. A parked wait
 * detaches when {@link parkBrokerJob} is called and leaves the job running for the resumed session.
 */
export function waitBrokerJob(
	owner: BrokerJobOwner,
	sessionId: string,
	toolCallId: string,
	dir: string,
	options: {
		signal?: AbortSignal;
		timeoutMs?: number;
		onOutput?: (text: string) => void;
		/** Storage key the owner knows the job by; defaults to `toolCallId`. */
		ownerKey?: string;
		/** Build the settled result from the full job output; the tail-only fallback is used when absent. */
		settle?: (dir: string, exitCode: number, cancelled: boolean, timedOut: boolean) => Promise<BashResult>;
	} = {},
): Promise<BashResult> {
	const { promise, resolve, reject } = Promise.withResolvers<BashResult>();
	let checking = false;
	let dirty = false;
	let finished = false;
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let kill: Promise<void> | undefined;
	let watcher: fs.FSWatcher | undefined;

	const cleanup = () => {
		watcher?.close();
		watcher = undefined;
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
		foregroundJobs.delete(job);
	};
	const job: ForegroundJob = {
		sessionId,
		toolCallId,
		key: options.ownerKey ?? toolCallId,
		dir,
		parked: false,
		detach: () => {
			watcher?.close();
			watcher = undefined;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
		},
		release: () => {
			if (finished) return;
			finished = true;
			cleanup();
			reject(new Error("Foreground call parked"));
		},
	};
	const stop = () => {
		if (job.parked || finished || kill) return;
		kill = ptree
			.exec([owner.script, "kill", sessionId, job.key], {
				env: ownerEnv(owner),
				allowNonZero: true,
			})
			.then(result => {
				if (result.exitCode !== 0) throw new Error(result.stderr || "job owner kill failed");
			});
		void kill.then(check, error => {
			cleanup();
			reject(error);
		});
	};
	const abort = () => stop();
	const check = async () => {
		if (finished || job.parked) return;
		if (checking) {
			dirty = true;
			return;
		}
		checking = true;
		try {
			do {
				dirty = false;
				const tail = await outputTail(dir);
				options.onOutput?.(tail.output);
				if (!fs.existsSync(path.join(dir, "done.json"))) continue;
				const raw = (await fs.promises.readFile(path.join(dir, "exit"), "utf8")).trim();
				if (kill) await kill;
				if (job.parked) return;
				finished = true;
				cleanup();
				const exitCode = raw === "killed" ? 143 : Number(raw);
				const cancelled = options.signal?.aborted === true && !timedOut;
				if (options.settle) {
					resolve(await options.settle(dir, exitCode, cancelled, timedOut));
					return;
				}
				const lines = tail.output.length ? tail.output.split("\n").length : 0;
				resolve({
					output: tail.output,
					exitCode,
					cancelled,
					timedOut,
					truncated: tail.bytes > 64 * 1024,
					totalBytes: tail.bytes,
					totalLines: lines,
					outputLines: lines,
					outputBytes: Buffer.byteLength(tail.output),
				});
			} while (dirty && !finished);
		} catch (error) {
			cleanup();
			reject(error);
		} finally {
			checking = false;
		}
	};

	// A resumed session watching the same job replaces the departed process's parked wait.
	for (const previous of foregroundJobs) {
		if (previous.dir === dir && previous.parked) foregroundJobs.delete(previous);
	}
	foregroundJobs.add(job);
	watcher = fs.watch(dir, (_event, filename) => {
		if (filename === "done.json" || filename === "output") void check();
	});
	watcher.on("error", error => {
		cleanup();
		reject(error);
	});
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.timeoutMs !== undefined) {
		timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
	}
	if (options.signal?.aborted) abort();
	void check();
	return promise;
}
