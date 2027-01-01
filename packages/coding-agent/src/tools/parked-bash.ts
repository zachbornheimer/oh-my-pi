/**
 * Detachable bash calls (`park: true`): the command runs under the job owner named by `OMP_JOBOWNER`,
 * outside this process, so a hibernating session can exit mid-call and read the result on resume.
 * The command is spawned once; every later wait attaches to the same job directory.
 *
 * Job directory, as the owner lays it out: `pid`, `output`, `exit`, and `done.json` written last.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isPidAlive, logger, ptree } from "@oh-my-pi/pi-utils";
import { quotePosixArgument } from "../utils/shell-quote";
import type { ToolSession } from ".";
import {
	type BashToolDetails,
	formatEmptyOutputNotice,
	formatExitCodeNotice,
	formatTimeoutNotice,
} from "./details/bash";
import { resolveOutputMaxColumns, resolveOutputSinkArtifactMaxBytes, resolveOutputSinkWindows } from "./output-meta";
import { OutputSink, type OutputSummary } from "./streaming-output";
import { toolResult } from "./tool-result";

/** Seconds without user input before a terminal extension may hibernate a waiting detachable call. */
export const PARK_TOOL_IDLE_SEC = 20;

const LIVENESS_CHECK_MS = 500;

/** The job owner, when this process was launched by a holder that can wait for a hibernated call. */
export function parkJobOwner(env: Record<string, string | undefined> = Bun.env): string | undefined {
	if (process.platform === "win32" || !env.OMP_TERMINAL_PARK_MARKER) return undefined;
	return env.OMP_JOBOWNER || undefined;
}

/** Whether bash calls of this session may be detachable: only the interactive main agent can hibernate. */
export function canParkBash(session: ToolSession): boolean {
	return session.hasUI && !session.taskDepth && parkJobOwner() !== undefined;
}

export interface ParkedBashSpawn {
	owner: string;
	sessionId: string;
	toolCallId: string;
	command: string;
	cwd: string;
	env: Record<string, string>;
	/** Epoch milliseconds at which the owner kills the command; absent for no deadline. */
	deadlineMs?: number;
}

/**
 * Starts the command under the job owner and returns its job directory. The directory name is the
 * job's identity: unique per invocation, since a provider may reuse a tool call id.
 */
export async function spawnParkedBash(job: ParkedBashSpawn): Promise<string> {
	const callId = job.toolCallId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "call";
	const key = `${callId}.${crypto.randomUUID().slice(0, 8)}`;
	// The owner's own controls must not reach the command, or a job it starts would inherit them.
	const script = `unset JOB_DEADLINE_MS JOB_DELIVERY_OWNER\ncd -- ${quotePosixArgument(job.cwd)} || exit\n${job.command}`;
	const result = await ptree.exec([job.owner, "spawn", job.sessionId, key, script], {
		cwd: job.cwd,
		env: {
			...job.env,
			// The waiting session delivers the result itself, so the owner's broker must not.
			JOB_DELIVERY_OWNER: "live",
			JOB_DEADLINE_MS: String(job.deadlineMs ?? 0),
		},
		allowNonZero: true,
		stderr: "full",
	});
	const dir = result.stdout.trim().split("\n").at(-1);
	if (result.exitCode !== 0 || !dir) {
		throw new Error(`job owner refused the job: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
	}
	return dir;
}

/** A wait this process holds on a detachable job. */
export interface ParkedBashWait {
	readonly sessionId: string;
	readonly toolCallId: string;
	/** Job identity handed to the terminal extension: the job directory name. */
	readonly key: string;
	readonly dir: string;
	/** The transcript records the job, so leaving this process must not cancel it. */
	readonly handedOff: boolean;
	/** This process stopped watching and is about to exit. */
	readonly detached: boolean;
	/** Stop watching without cancelling: this process is about to exit. */
	detach(): void;
	/** Settle the wait as `released`, leaving the job running. */
	release(): void;
}

const waits = new Map<string, ParkedBashWait>();

/** The detachable call this session is waiting on. */
export function parkedBashWait(sessionId: string): ParkedBashWait | undefined {
	return waits.get(sessionId);
}

/** Whether the owner has published the job's result. */
export function parkedBashSettled(dir: string): boolean {
	return fs.existsSync(path.join(dir, "done.json"));
}

function runnerGone(dir: string): boolean {
	try {
		const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
		// `done.json` is re-checked after the pid: the runner publishes it before it exits.
		return (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) && !parkedBashSettled(dir);
	} catch {
		return !parkedBashSettled(dir);
	}
}

/**
 * Waits for the job. `done`: it published a result. `lost`: its runner died without one.
 * `cancelled`: `signal` aborted and the job was told to stop. `released`: this process lets go
 * of a handed-off job, which keeps running.
 */
export function awaitParkedBash(options: {
	sessionId: string;
	toolCallId: string;
	dir: string;
	handedOff: boolean;
	signal?: AbortSignal;
}): Promise<"done" | "lost" | "cancelled" | "released"> {
	const { sessionId, dir, signal } = options;
	const key = path.basename(dir);
	const { promise, resolve } = Promise.withResolvers<"done" | "lost" | "cancelled" | "released">();
	let timer: NodeJS.Timeout | undefined;
	let handedOff = options.handedOff;
	let detached = false;
	const stop = (): void => {
		clearInterval(timer);
		signal?.removeEventListener("abort", cancel);
	};
	const finish = (outcome: "done" | "lost" | "cancelled" | "released"): void => {
		stop();
		if (waits.get(sessionId) === wait) waits.delete(sessionId);
		resolve(outcome);
	};
	const cancel = (): void => {
		if (!parkedBashSettled(dir)) {
			// The runner leads its own process group and stops the command's group on TERM. This also works in a
			// process resumed without the owner in its environment.
			try {
				const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
				if (Number.isInteger(pid) && pid > 1) process.kill(-pid, "SIGTERM");
			} catch (error) {
				logger.warn("Failed to stop detached bash job", { dir, error: String(error) });
			}
		}
		finish("cancelled");
	};
	const check = (): void => {
		if (parkedBashSettled(dir)) finish("done");
		else if (runnerGone(dir)) finish("lost");
	};
	const wait: ParkedBashWait = {
		sessionId,
		toolCallId: options.toolCallId,
		key,
		dir,
		get handedOff() {
			return handedOff;
		},
		get detached() {
			return detached;
		},
		detach: () => {
			handedOff = true;
			detached = true;
			stop();
		},
		release: () => finish("released"),
	};
	waits.set(sessionId, wait);
	if (signal?.aborted) cancel();
	else {
		signal?.addEventListener("abort", cancel, { once: true });
		timer = setInterval(check, LIVENESS_CHECK_MS);
		check();
	}
	return promise;
}

async function summarizeOutput(
	session: Pick<ToolSession, "settings" | "allocateOutputArtifact">,
	file: string,
	sanitize: ((text: string) => string) | undefined,
): Promise<OutputSummary> {
	const { settings } = session;
	const sink = new OutputSink({
		allocateArtifact: session.allocateOutputArtifact,
		...resolveOutputSinkWindows(settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
		chunkThrottleMs: 0,
	});
	try {
		const output = Bun.file(file);
		if (await output.exists()) {
			// Redaction needs the whole text: a secret may span two chunks.
			if (sanitize) sink.push(sanitize(await output.text()));
			else {
				const decoder = new TextDecoder();
				for await (const chunk of output.stream()) sink.push(decoder.decode(chunk, { stream: true }));
			}
		}
		return await sink.dump();
	} finally {
		await sink.dispose();
	}
}

/**
 * The bash result of a job that ended. `interrupted` means something killed it (not its own deadline),
 * so the turn that started it should not go on by itself.
 */
export async function settleParkedBash(
	session: Pick<ToolSession, "settings" | "allocateOutputArtifact">,
	dir: string,
	sanitize?: (text: string) => string,
): Promise<{ result: AgentToolResult<BashToolDetails>; interrupted: boolean }> {
	const read = (name: string) =>
		Bun.file(path.join(dir, name))
			.text()
			.catch(() => "");
	const [done, exit, summary] = await Promise.all([
		read("done.json"),
		read("exit"),
		summarizeOutput(session, path.join(dir, "output"), sanitize),
	]);
	const exitCode = done && exit.trim() ? Number(exit) : undefined;
	const timedOut = done.includes('"timedOut":true');
	const lines = [summary.output || formatEmptyOutputNotice(exitCode)];
	const details: BashToolDetails = { wallTimeNoticeEmitted: false };
	if (timedOut) {
		details.timedOut = true;
		lines.push("", `[${formatTimeoutNotice()}]`);
	} else if (exitCode === undefined) {
		lines.push("", "[job lost: its runner exited without a result; the command's outcome is unknown]");
	} else if (exitCode !== 0) {
		lines.push("", formatExitCodeNotice(exitCode));
	}
	if (exitCode !== undefined && exitCode !== 0) details.exitCode = exitCode;
	const builder = toolResult(details)
		.content([{ type: "text", text: lines.join("\n") }])
		.truncationFromSummary(summary, { direction: "tail" });
	if (timedOut || exitCode !== 0) builder.error();
	return { result: builder.done(), interrupted: !timedOut && (exitCode === 130 || exitCode === 143) };
}
