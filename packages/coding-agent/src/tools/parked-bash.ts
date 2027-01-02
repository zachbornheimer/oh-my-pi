/**
 * Detachable bash calls: the command runs under the job owner named by `OMP_JOBOWNER`, outside this
 * process, so a hibernating session can exit mid-call and read the result on resume. The command is
 * spawned once; every later wait attaches to the same job directory.
 *
 * Job directory, as the owner lays it out: `pid`, `output`, `exit`, and `done.json` written last.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isPidAlive, logger, ptree } from "@oh-my-pi/pi-utils";
import { executeBash } from "../exec/bash-executor";
import { shellProcessCommand } from "../exec/shell-process";
import { cfgBashGitGuard } from "../exec/settings";
import { nativeShapingOff } from "../spotlight";
import { ovnfsCommand } from "../task/settings";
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

/** Environment entries a shell manages itself and a write-back must leave alone. */
const SHELL_BOOKKEEPING_VARIABLES = new Set([
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
	"BASH_EXECUTION_STRING",
	"BASH_COMMAND",
	"FUNCNAME",
	"LINENO",
	"RANDOM",
	"SECONDS",
]);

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
	/** The session shell's functions and aliases the command starts from. */
	seedScript?: string;
	/** Directory that receives the command's final cwd and exported environment when it ends. */
	stateDir?: string;
	/** Epoch milliseconds at which the owner kills the command; absent for no deadline. */
	deadlineMs?: number;
}

function encodeEnv(env: Record<string, string>): string {
	let encoded = "";
	for (const [key, value] of Object.entries(env)) encoded += `${key}=${value}\0`;
	return encoded;
}

function parseEnv(encoded: string): Map<string, string> {
	const parsed = new Map<string, string>();
	for (const entry of encoded.split("\0")) {
		const equals = entry.indexOf("=");
		if (equals <= 0) continue;
		parsed.set(entry.slice(0, equals), entry.slice(equals + 1));
	}
	return parsed;
}

/**
 * Starts the command under the job owner and returns its job directory. The directory name is the
 * job's identity: unique per invocation, since a provider may reuse a tool call id.
 */
export async function spawnParkedBash(job: ParkedBashSpawn): Promise<string> {
	const callId = job.toolCallId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "call";
	const key = `${callId}.${crypto.randomUUID().slice(0, 8)}`;
	const stateDir = job.stateDir;
	if (stateDir) await fs.promises.mkdir(stateDir, { recursive: true });
	// Without a write-back directory, the baseline still rides a temp file the launcher removes.
	const baselinePath = stateDir
		? path.join(stateDir, "baseline.env")
		: path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-parked-env-")), "baseline.env");
	await Bun.write(baselinePath, encodeEnv(job.env));
	if (stateDir) await Bun.write(path.join(stateDir, "baseline.cwd"), `${job.cwd}\n`);

	// The command runs in this build's embedded shell (bash 5.3 and its in-process utilities), as a
	// process of its own under the job owner. The launcher script only has to be /bin/bash 3.2-safe.
	const seedPath = job.seedScript
		? path.join(stateDir ?? path.dirname(baselinePath), "seed.sh")
		: undefined;
	if (seedPath && job.seedScript) await fs.promises.writeFile(seedPath, job.seedScript, { mode: 0o600 });
	const inner: string[] = [`cd -- ${quotePosixArgument(job.cwd)} || exit 1`];
	if (stateDir) {
		const cwdFile = quotePosixArgument(path.join(stateDir, "cwd"));
		const envFile = quotePosixArgument(path.join(stateDir, "env"));
		// Within the embedded shell the EXIT trap sees the command's own status and preserves it.
		// A command may set its own EXIT trap; the `trap` wrapper below keeps that trap and the
		// state-saving chain in one EXIT trap, so neither is lost.
		inner.push(
			`__omp_parked_save() { __omp_rc=\${1:-$?}; pwd > ` +
				cwdFile +
				" 2>/dev/null || true; env -0 > " +
				envFile +
				" 2>/dev/null || true; return 0; }",
			"__omp_user_exit_trap=",
			"__omp_parked_chain() {",
			'\t__omp_status=$?',
			'\t__omp_parked_save "$__omp_status"',
			'\tif [ -n "$__omp_user_exit_trap" ]; then',
			'\t\teval "$__omp_user_exit_trap"',
			'\t\t__omp_parked_save "$__omp_status"',
			"\tfi",
			'\texit "$__omp_status"',
			"}",
			'__omp_is_exit_sig() { case "$1" in EXIT|0) return 0;; esac; return 1; }',
			"trap() {",
			'\t__omp_trap_show=0',
			`\tif [ "\${1:-}" = "-p" ]; then __omp_trap_show=1; shift; fi`,
			`\tif [ "\${1:-}" = "-l" ]; then builtin trap -l; return $?; fi`,
			`\tif [ "\${1:-}" = "--" ]; then shift; fi`,
			'\tif [ "$__omp_trap_show" -eq 1 ] || [ "$#" -eq 0 ]; then',
			'\t\t__omp_trap_exit=0',
			'\t\t__omp_trap_other=()',
			'\t\tif [ "$#" -eq 0 ]; then __omp_trap_exit=1; fi',
			'\t\tfor __omp_trap_sig in "$@"; do',
			'\t\t\tif __omp_is_exit_sig "$__omp_trap_sig"; then __omp_trap_exit=1; else __omp_trap_other+=("$__omp_trap_sig"); fi',
			"\t\tdone",
			'\t\tif [ "$__omp_trap_exit" -eq 1 ] && [ -n "$__omp_user_exit_trap" ]; then',
			'\t\t\tprintf "trap -- %q EXIT\\n" "$__omp_user_exit_trap"',
			"\t\tfi",
			'\t\tif [ "$__omp_trap_show" -eq 1 ]; then',
			`\t\t\tif [ \${#__omp_trap_other[@]} -gt 0 ]; then builtin trap -p "\${__omp_trap_other[@]}"; fi`,
			"\t\telse",
			"\t\t\tbuiltin trap -p | while IFS= read -r __omp_trap_line; do",
			'\t\t\t\tcase "$__omp_trap_line" in *__omp_parked_chain*) continue;; esac',
			'\t\t\t\tprintf "%s\\n" "$__omp_trap_line"',
			"\t\t\tdone",
			"\t\tfi",
			"\t\treturn 0",
			"\tfi",
			`\t__omp_trap_action=\${1-}`,
			'\tif [ "$#" -gt 0 ]; then shift; fi',
			'\t__omp_trap_clear=0',
			'\t[ "$__omp_trap_action" = "-" ] && __omp_trap_clear=1',
			"\t__omp_trap_other=()",
			'\tfor __omp_trap_sig in "$@"; do',
			'\t\tif __omp_is_exit_sig "$__omp_trap_sig"; then',
			'\t\t\tif [ "$__omp_trap_clear" -eq 1 ]; then __omp_user_exit_trap=""; else __omp_user_exit_trap="$__omp_trap_action"; fi',
			'\t\telse __omp_trap_other+=("$__omp_trap_sig"); fi',
			"\tdone",
			`\tif [ \${#__omp_trap_other[@]} -gt 0 ]; then`,
			`\t\tif [ "$__omp_trap_clear" -eq 1 ]; then builtin trap - "\${__omp_trap_other[@]}"; else builtin trap "$__omp_trap_action" "\${__omp_trap_other[@]}"; fi`,
			"\tfi",
			"\tbuiltin trap '__omp_parked_chain' EXIT",
			"\treturn 0",
			"}",
			"builtin trap '__omp_parked_chain' EXIT",
		);
	}
	inner.push(job.command);
	const worker = shellProcessCommand({ command: inner.join("\n"), source: seedPath, cwd: job.cwd });
	const workerArgv = [worker.application, ...worker.args].map(quotePosixArgument).join(" ");

	// The owner's own variables must not replace the session's env (or reach the command's env dump).
	const envKeys = Object.keys(job.env);
	const keepPattern = (envKeys.length > 0 ? envKeys : ["__omp_no_keep__"]).map(quotePosixArgument).join("|");
	const launcher = [
		`for __omp_k in $(compgen -e); do case "$__omp_k" in ${keepPattern}) ;; *) unset "$__omp_k" 2>/dev/null || true ;; esac; done`,
		`while IFS= read -r -d '' __omp_e; do export "$__omp_e" 2>/dev/null || true; done < ${quotePosixArgument(baselinePath)}`,
		...(stateDir ? [] : [`rm -f ${quotePosixArgument(baselinePath)}`]),
		`cd -- ${quotePosixArgument(job.cwd)} || exit 1`,
		`exec ${workerArgv}`,
	].join("\n");
	const result = await ptree.exec([job.owner, "spawn", job.sessionId, key, launcher], {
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



/** The detachable calls this session is waiting on. */
export function parkedBashWaits(sessionId: string): ParkedBashWait[] {
	return [...waits.values()].filter(wait => wait.sessionId === sessionId);
}

/** The detachable wait on `dir`, if this process still watches it. */
export function parkedBashWaitForDir(dir: string): ParkedBashWait | undefined {
	return waits.get(dir);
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
	/** Receives output appended to the job's file while it runs. */
	onOutput?: (chunk: string) => void;
}): Promise<"done" | "lost" | "cancelled" | "released"> {
	const { sessionId, dir, signal } = options;
	const key = path.basename(dir);
	const { promise, resolve } = Promise.withResolvers<"done" | "lost" | "cancelled" | "released">();
	let timer: NodeJS.Timeout | undefined;
	let handedOff = options.handedOff;
	let detached = false;
	let outputOffset = 0;
	let finished = false;
	const decoder = new TextDecoder();
	const outputBuffer = Buffer.allocUnsafe(64 * 1024);
	// Reads only what was appended since the last poll, so a chatty build never re-reads its whole output.
	const drainOutput = (): void => {
		if (!options.onOutput) return;
		let fd: number | undefined;
		try {
			fd = fs.openSync(path.join(dir, "output"), "r");
			const size = fs.fstatSync(fd).size;
			if (size < outputOffset) outputOffset = 0;
			while (outputOffset < size) {
				const bytesRead = fs.readSync(fd, outputBuffer, 0, Math.min(outputBuffer.length, size - outputOffset), outputOffset);
				if (bytesRead <= 0) break;
				outputOffset += bytesRead;
				// Stream decoding keeps a multibyte character split across chunks intact.
				const text = decoder.decode(outputBuffer.subarray(0, bytesRead), { stream: true });
				if (text.length > 0) options.onOutput(text);
			}
		} catch {
			// No output written yet.
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	};
	const stop = (): void => {
		clearInterval(timer);
		signal?.removeEventListener("abort", cancel);
	};
	const finish = (outcome: "done" | "lost" | "cancelled" | "released"): void => {
		if (finished) return;
		finished = true;
		if (outcome === "done" || outcome === "lost") drainOutput();
		const tail = decoder.decode();
		if (tail.length > 0 && options.onOutput) options.onOutput(tail);
		stop();
		if (waits.get(dir) === wait) waits.delete(dir);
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
		drainOutput();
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
	waits.set(dir, wait);
	if (signal?.aborted) cancel();
	else {
		signal?.addEventListener("abort", cancel, { once: true });
		timer = setInterval(check, LIVENESS_CHECK_MS);
		check();
	}
	return promise;
}

/**
 * Applies a foreground detached call's exported-variable changes back to the session's persistent
 * shell; commands always start in the session cwd, so the call's final cwd is reported instead.
 */
export async function applyParkedShellState(
	session: Pick<ToolSession, "settings" | "spotlight" | "isToolActive">,
	options: {
		stateDir: string;
		sessionId: string;
		sessionEnv: Record<string, string>;
		/** Where the session's shell starts each call; a different final cwd is reported, not kept. */
		sessionCwd: string;
		cwd?: string;
	},
): Promise<{ movedCwd: boolean }> {
	const read = (name: string) =>
		Bun.file(path.join(options.stateDir, name))
			.text()
			.catch(() => "");
	const [finalCwd, finalEnvText, baselineEnvText] = await Promise.all([
		read("cwd"),
		read("env"),
		read("baseline.env"),
	]);
	if (!finalCwd && !finalEnvText) return { movedCwd: false };
	const finalEnv = parseEnv(finalEnvText);
	const baseline = parseEnv(baselineEnvText);
	const lines: string[] = [];
	const cwd = finalCwd.trim();
	for (const [key, value] of finalEnv) {
		if (SHELL_BOOKKEEPING_VARIABLES.has(key)) continue;
		if (baseline.get(key) === value) continue;
		lines.push(`export ${key}=${quotePosixArgument(value)}`);
	}
	for (const key of baseline.keys()) {
		if (SHELL_BOOKKEEPING_VARIABLES.has(key)) continue;
		if (!finalEnv.has(key)) lines.push(`unset ${key}`);
	}
	const movedCwd = cwd !== "" && cwd !== options.sessionCwd;
	if (lines.length === 0) return { movedCwd };
	const result = await executeBash(lines.join("\n"), {
		cwd: options.cwd,
		env: options.sessionEnv,
		sessionKey: options.sessionId,
		minimize: !nativeShapingOff(session),
		gitGuard: cfgBashGitGuard.get(session.settings),
		ovnfs: ovnfsCommand(session.settings),
		timeout: 10_000,
	});
	if (result.exitCode !== 0) {
		logger.warn("Could not apply a detached bash call's shell state", { stateDir: options.stateDir, error: result.output });
	}
	return { movedCwd };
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
