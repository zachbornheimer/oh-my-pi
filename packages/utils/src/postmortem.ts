import * as fs from "node:fs";
import { APP_NAME } from "./dirs";
import { openInspectorOnce } from "./inspector";
import * as logger from "./logger";
import { classifyBrokenPipe, isContainedRuntimeFault, isIpcSendEpipe } from "./runtime-fault";
import { restoreTerminalStderr } from "./stderr-guard";
import { toError } from "./type-guards";

// The Bun-quirk classification is owned by ./runtime-fault; these names are
// re-exported so existing `postmortem.*` callers keep their imports.
export {
	classifyBrokenPipe,
	isIpcSendEpipe,
	isInternalSocketClosedError,
	isWorkerIpcDeserializeError,
} from "./runtime-fault";
export type { BrokenPipeSource } from "./runtime-fault";

/** Why a cleanup pass is running. */
export enum Reason {
	PRE_EXIT = "pre_exit",
	EXIT = "exit",
	SIGINT = "sigint",
	SIGTERM = "sigterm",
	SIGHUP = "sighup",
	UNCAUGHT_EXCEPTION = "uncaught_exception",
	UNHANDLED_REJECTION = "unhandled_rejection",
	MANUAL = "manual",
}

interface CleanupRegistration {
	id: string;
	callback: (reason: Reason) => Promise<void> | void;
	exitOnly: boolean;
	/** How long a pass waits for this callback, when longer than {@link CLEANUP_DEADLINE_MS}. */
	deadlineMs: number | undefined;
	/** Printed to stderr when exit waits on this callback alone; see {@link CleanupRegistrationOptions.waitMessage}. */
	waitMessage: string | undefined;
	cancelled: boolean;
	lastPass: number;
}

/** The deadline of one cleanup pass, which callbacks with their own `deadlineMs` hold open. */
interface CleanupPassDeadline {
	extend(pending: Promise<unknown>, deadlineMs: number, waitMessage?: string): void;
	/** Whether a callback with its own deadline still holds the pass open. */
	extended(): boolean;
}

// Active cleanup callbacks in registration order. Registrations survive
// keep-alive passes; `lastPass` enforces at-most-once invocation per pass.
const callbackList: CleanupRegistration[] = [];
let cleanupStage: "idle" | "running" | "complete" = "idle";
let cleanupPass = 0;
let activeCleanupReason: Reason | undefined;
let activeCleanupKeepAlive = false;
// Callbacks invoked late (registered while a pass runs), joined by the active
// pass before it settles.
let activeLatePromises: Promise<void>[] | undefined;
let activePassDeadline: CleanupPassDeadline | undefined;
const CLEANUP_DEADLINE_MS = 10_000;

/**
 * Stamped by the extension-load guard on the throwing replacement it installs
 * over `process.exit`/`process.reallyExit`, carrying the native primitive it
 * shadows. {@link exitProcess} reads through it so a signal during the guard
 * still terminates (#6488, #7393). `Symbol.for` survives duplicate module
 * instances across bundles/realms.
 */
export const NATIVE_PROCESS_EXIT = Symbol.for("omp.postmortem.nativeProcessExit");

/** Stamped by `withHostGuard` on each throwing exit replacement: the load windows still open (#ZYS-10217). */
export const HOST_GUARD_EXIT_INFO = Symbol.for("omp.postmortem.hostGuardExitInfo");

type HardExitFn = (code?: number) => never;

/**
 * Walk a guarded exit primitive down to the native it shadows, following the
 * `NATIVE_PROCESS_EXIT` chain (cycle-guarded) until a link carries no stamp.
 */
function nativeHardExit(fn: HardExitFn | undefined): HardExitFn | undefined {
	let current = fn;
	const seen = new Set<HardExitFn>();
	while (typeof current === "function" && !seen.has(current)) {
		seen.add(current);
		const behind = Reflect.get(current, NATIVE_PROCESS_EXIT);
		if (typeof behind !== "function") return current;
		current = behind as HardExitFn;
	}
	return typeof current === "function" ? current : undefined;
}

/** The load windows still open behind a throwing exit primitive, if any. */
function guardedExitWindows(fn: HardExitFn | undefined): ReadonlyMap<string, number> | undefined {
	let current = fn;
	const seen = new Set<HardExitFn>();
	while (typeof current === "function" && !seen.has(current)) {
		seen.add(current);
		const info = Reflect.get(current, HOST_GUARD_EXIT_INFO);
		if (info instanceof Map) return info as ReadonlyMap<string, number>;
		const behind = Reflect.get(current, NATIVE_PROCESS_EXIT);
		if (typeof behind !== "function") return undefined;
		current = behind as HardExitFn;
	}
	return undefined;
}

const reportedInterceptedShutdowns = new Set<string>();

/** Names the entries holding an intercepted shutdown open, once per set, on stderr. */
function reportInterceptedShutdown(windows: ReadonlyMap<string, number>): void {
	const who = [...windows.keys()].join(", ") || "an extension/hook module";
	if (reportedInterceptedShutdowns.has(who)) return;
	reportedInterceptedShutdowns.add(who);
	process.stderr.write(
		`[omp] extension loading was still guarded for ${who} at shutdown; exiting through the native exit.\n`,
	);
}

/**
 * A failed exit primitive is not actionable: the next primitive below and the
 * final throw are the containment, so the catch is not read as a swallowed
 * failure.
 */
function ignoredExit(_error: unknown): void {}

/**
 * Hard-exit the process through the native primitive, resolved on every call.
 *
 * The native exit is re-resolved here rather than bound at module load: the
 * extension/hook loader's `withHostGuard` transiently swaps
 * `process.reallyExit`/`process.exit` for a stub that throws, and the shipped
 * bundle can evaluate this module inside that guard window, so binding at init
 * could freeze the throwing stub forever (#7393). Both globals are reinstalled
 * to their natives before exiting: Bun's `process.exit` re-reads
 * `process.reallyExit` at call time, so exiting through one primitive while its
 * sibling still holds the stub re-enters the guard (#11789). `reallyExit` is
 * preferred; `process.exit` and `SIGKILL` are fallbacks so a poisoned or absent
 * chain can never leave the process alive. `logger.flush()` runs first because
 * `reallyExit` skips the `exit` event the logger otherwise flushes on.
 */
export function exitProcess(code: number): never {
	logger.flush();
	const reallyExit = nativeHardExit(typeof process.reallyExit === "function" ? process.reallyExit : undefined);
	const exit = nativeHardExit(process.exit as HardExitFn);
	if (reallyExit) process.reallyExit = reallyExit as typeof process.reallyExit;
	if (exit) process.exit = exit as typeof process.exit;
	try {
		reallyExit?.call(process, code);
	} catch (error) {
		ignoredExit(error);
	}
	try {
		exit?.call(process, code);
	} catch (error) {
		ignoredExit(error);
	}
	try {
		process.kill(process.pid, "SIGKILL");
	} catch (error) {
		ignoredExit(error);
	}
	throw new Error(`exitProcess(${code}) failed to terminate the process`);
}

let cleanupPromise: Promise<void> | undefined;
let stdioDisconnectRegistrations = 0;

/** User-facing command printed after fatal or SIGTERM cleanup so interrupted work can be resumed. */
export interface FatalRecoveryHint {
	/** Stable label identifying the recoverable session or process. */
	label: string;
	/** Complete shell command the user can execute to resume the interrupted work. */
	command: string;
}

type FatalRecoveryHintProvider = () => FatalRecoveryHint | undefined;
const fatalRecoveryHintProviders = new Set<FatalRecoveryHintProvider>();

function invokeCleanup(
	registration: CleanupRegistration,
	reason: Reason,
	keepAlive: boolean,
	pass: number,
): Promise<void> | void {
	if (registration.cancelled || registration.lastPass === pass) return;
	if (registration.exitOnly && keepAlive) return;
	registration.lastPass = pass;
	return registration.callback(reason);
}

/**
 * Run every registered callback for `reason`, at most once each, then settle.
 *
 * `keepAlive` marks a manual pass ({@link cleanup}): it returns the stage to
 * `idle` so later resources are still cleaned at the real exit, and exit-only
 * callbacks skip it without consuming their registration. An exit-driven pass
 * settles to `complete` and stays there.
 */
function runCleanup(reason: Reason, keepAlive = false): Promise<void> {
	switch (cleanupStage) {
		case "idle":
			cleanupStage = "running";
			break;
		case "running":
			return cleanupPromise ?? Promise.resolve();
		case "complete":
			return Promise.resolve();
	}

	const pass = ++cleanupPass;
	activeCleanupReason = reason;
	activeCleanupKeepAlive = keepAlive;
	const late: Promise<void>[] = [];
	activeLatePromises = late;
	const settle = (): void => {
		if (activeLatePromises === late) activeLatePromises = undefined;
		if (cleanupPass !== pass) return;
		cleanupStage = keepAlive ? "idle" : "complete";
		if (keepAlive) {
			activeCleanupReason = undefined;
			activeCleanupKeepAlive = false;
		}
	};

	// The pass ends once every callback settles, or at CLEANUP_DEADLINE_MS, held
	// open while a callback with a longer `deadlineMs` is still pending.
	const deadline = Promise.withResolvers<void>();
	const deadlineTimers: NodeJS.Timeout[] = [];
	let baseDeadlineElapsed = false;
	let openExtensions = 0;
	let passDone = false;
	const expireIfDue = (): void => {
		if (passDone || !baseDeadlineElapsed || openExtensions > 0) return;
		passDone = true;
		logger.error("Cleanup deadline exceeded; proceeding with exit", { reason });
		settle();
		deadline.resolve();
	};
	// Holds that still keep the pass open and have a message for the user. The
	// message prints once the pass waits on nothing else, so a terminal owner has
	// already released the screen and the user sees why exit is slow.
	const announced: { message: string; until: number; open: () => boolean }[] = [];
	let othersSettled = false;
	const announce = (): void => {
		if (passDone || !othersSettled) return;
		for (const hold of announced.splice(0)) {
			if (!hold.open()) continue;
			const seconds = Math.max(1, Math.ceil((hold.until - Date.now()) / 1000));
			try {
				fs.writeSync(2, `${hold.message} (up to ${seconds} s)…\n`);
			} catch {}
		}
	};
	const passDeadline: CleanupPassDeadline = {
		extend(pending, deadlineMs, waitMessage) {
			if (passDone || deadlineMs <= 0) return;
			openExtensions++;
			let open = true;
			const close = (): void => {
				if (!open) return;
				open = false;
				openExtensions--;
				// Check on a later macrotask: when this was the last pending callback,
				// the pass completes first and no deadline is reported.
				deadlineTimers.push(setTimeout(expireIfDue, 0));
			};
			deadlineTimers.push(setTimeout(close, deadlineMs));
			pending.then(close, close);
			if (waitMessage !== undefined) {
				announced.push({ message: waitMessage, until: Date.now() + deadlineMs, open: () => open });
				// On a later macrotask, so a callback that is already done closes first.
				if (othersSettled) deadlineTimers.push(setTimeout(announce, 0));
			}
		},
		extended: () => !passDone && openExtensions > 0,
	};
	activePassDeadline = passDeadline;

	// Snapshot the pass. Registrations added while a keep-alive cleanup runs are
	// invoked by register() when appropriate and remain active for later passes.
	const snapshot = callbackList.toReversed();
	const promises = snapshot.map(registration => {
		return Promise.try(() => {
			const pending = invokeCleanup(registration, reason, keepAlive, pass);
			if (pending && registration.deadlineMs !== undefined) {
				passDeadline.extend(pending, registration.deadlineMs, registration.waitMessage);
			}
			return pending;
		});
	});
	void Promise.allSettled(promises.filter((_, index) => snapshot[index]?.deadlineMs === undefined)).then(() => {
		othersSettled = true;
		deadlineTimers.push(setTimeout(announce, 0));
	});

	const cleanupSettled = Promise.allSettled(promises).then(async results => {
		for (const result of results) {
			if (result.status === "rejected") {
				const err = toError(result.reason);
				logger.error("Cleanup callback failed", { err, stack: err.stack });
			}
		}
		// Join callbacks registered while this pass ran (already error-caught);
		// each batch may register more. The deadline race still bounds the pass.
		while (late.length > 0) await Promise.allSettled(late.splice(0));
		settle();
	});
	deadlineTimers.push(
		setTimeout(() => {
			baseDeadlineElapsed = true;
			// The pass no longer waits on the other callbacks, so a hold still open
			// is what exit waits on; terminal owners released the screen synchronously.
			othersSettled = true;
			announce();
			expireIfDue();
		}, CLEANUP_DEADLINE_MS),
	);
	const passPromise = Promise.race([cleanupSettled, deadline.promise]).finally(() => {
		passDone = true;
		for (const timer of deadlineTimers) clearTimeout(timer);
		if (activePassDeadline === passDeadline) activePassDeadline = undefined;
		// A re-armed pass must drop only its own settled promise; an older
		// deadline-limited pass may finish after a newer one has already started.
		if (keepAlive && cleanupPass === pass && cleanupPromise === passPromise) cleanupPromise = undefined;
	});
	cleanupPromise = passPromise;
	return cleanupPromise;
}

/** Recycle callbacks for the active advanced-serialization worker IPC channels. */
const workerIpcFaultHandlers = new Set<(err: Error) => void>();

/**
 * Register a fault/recycle callback for an active advanced-serialization worker
 * IPC channel. Bun surfaces a malformed frame as a process-global
 * `uncaughtException` ({@link isWorkerIpcDeserializeError}) with no way to
 * attribute it to a channel, so every registered handler is invoked to
 * conservatively fault its worker. Returns an unregister function; callers MUST
 * unregister when the worker exits.
 */
export function registerWorkerIpcFaultHandler(handler: (err: Error) => void): () => void {
	workerIpcFaultHandlers.add(handler);
	return () => workerIpcFaultHandlers.delete(handler);
}

/** Invoke every registered worker IPC fault handler, isolating handler throws. */
function faultWorkerIpcChannels(err: Error): void {
	for (const handler of workerIpcFaultHandlers) {
		try {
			handler(err);
		} catch (handlerErr) {
			logger.warn("Worker IPC fault handler threw", { err: handlerErr });
		}
	}
}

/**
 * Graceful shutdown driven by `process.stdout`'s own `error` event: a closed
 * stdout consumer delivers the broken-pipe write here, attributable to stdout
 * by construction. Only the broken-pipe case is claimed; a non-EPIPE stdout
 * error is left for other `error` listeners (the TUI treats a disconnect as
 * SIGHUP/exit-129), and attaching this listener already suppresses Node's
 * default throw.
 */
function onStdoutDisconnect(err: Error): void {
	if (classifyBrokenPipe(err) !== "stdio-write") return;
	logger.warn("Stdout peer disconnected; shutting down gracefully", { err });
	void runQuit(0, "native", { drainStdout: false });
}

/**
 * Treat a closed stdout consumer as a graceful peer disconnect for the caller's
 * active lifetime. Attaches one shared, ref-counted `process.stdout` `error`
 * listener; the returned callback removes the registration and the listener
 * detaches when the last registrant unregisters.
 */
export function registerStdioDisconnectHandling(): () => void {
	let registered = true;
	if (Bun.isMainThread && stdioDisconnectRegistrations === 0) {
		process.stdout.on("error", onStdoutDisconnect);
	}
	stdioDisconnectRegistrations++;
	return () => {
		if (!registered) return;
		registered = false;
		stdioDisconnectRegistrations--;
		if (Bun.isMainThread && stdioDisconnectRegistrations === 0) {
			process.stdout.removeListener("error", onStdoutDisconnect);
		}
	};
}

/**
 * Fail a process entry whose event loop drains while `work` is still pending.
 *
 * The verdict is taken at `exit`, not `beforeExit`: on Windows Bun emits
 * `beforeExit` while I/O is still in flight and then keeps running (#13470), so
 * an unref'd timer armed at `beforeExit` clears the mark if the loop turns
 * again. A non-zero exit code is already a failure verdict and is left alone.
 * `describe` names the running command (never user arguments).
 */
export function reportUnsettledEntry(work: Promise<unknown>, describe?: () => string | undefined): void {
	let pending = true;
	let drained = false;
	const settled = (): void => {
		pending = false;
	};
	// Observe both outcomes without claiming the rejection: the caller's `.catch` still owns it.
	void work.then(settled, settled);
	process.on("beforeExit", () => {
		if (!pending) return;
		drained = true;
		setTimeout(() => {
			drained = false;
		}, 0).unref();
	});
	process.once("exit", code => {
		if (!pending || !drained || code !== 0) return;
		const command = describe?.();
		const subject = command ? `\`${APP_NAME} ${command}\`` : "command";
		const message = `${subject} ended before completing: the event loop drained while it was still pending (rerun with PI_DEBUG_STARTUP=1 to see the last phase reached)`;
		try {
			fs.writeSync(2, `${APP_NAME}: ${message}\n`);
		} catch {}
		logger.error(message, { command });
		process.exitCode = 1;
	});
}

// Expected teardown artifacts (a browser run-scope abort at normal run end).
// `Symbol.for` so the marker survives duplicate module instances.
const EXPECTED_CLEANUP = Symbol.for("omp.expectedCleanupError");

/**
 * Mark an error as expected cleanup fallout so the global fatal handlers
 * downgrade it to a log line instead of tearing down the process. Returns the
 * same error for inline use at the `abort()` callsite.
 */
export function markExpectedCleanupError<T extends object>(reason: T): T {
	Reflect.set(reason, EXPECTED_CLEANUP, true);
	return reason;
}

function hasExpectedCleanupMarker(reason: unknown): boolean {
	let current: unknown = reason;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
		if (Reflect.get(current, EXPECTED_CLEANUP) === true) return true;
		current = Reflect.get(current, "cause");
	}
	return false;
}

/**
 * Whether `reason` (or any object in its bounded `cause` chain) was explicitly
 * marked via {@link markExpectedCleanupError}. Runtime error names and codes
 * are intentionally insufficient: unmarked `AbortError` and socket failures
 * can originate from application code and must remain fatal when unhandled.
 */
export function isExpectedCleanupError(reason: unknown): boolean {
	return hasExpectedCleanupMarker(reason);
}

/** Interceptors consulted by the global `unhandledRejection` handler before the fatal path. */
const rejectionInterceptors = new Set<(reason: unknown) => boolean>();

function interceptRejection(reason: unknown): boolean {
	for (const interceptor of rejectionInterceptors) {
		try {
			if (interceptor(reason)) return true;
		} catch (interceptorErr) {
			logger.warn("Unhandled-rejection interceptor threw; continuing with fatal path", { err: interceptorErr });
		}
	}
	return false;
}

/**
 * Without the CLI's handlers (SDK embedding), interceptors still need a
 * listener. It exists only while interceptors do, and rethrows what none
 * consumes unless the host listens too, keeping Bun's default.
 */
let embeddedRejectionListener: ((reason: unknown) => void) | undefined;

/**
 * Register an interceptor consulted before an unhandled rejection tears the
 * process down. A consuming interceptor owns reporting and keeps the process alive.
 */
export function interceptUnhandledRejections(interceptor: (reason: unknown) => boolean): () => void {
	rejectionInterceptors.add(interceptor);
	if (!processHandlersInstalled && Bun.isMainThread && !embeddedRejectionListener) {
		const listener = (reason: unknown) => {
			if (interceptRejection(reason) || process.listenerCount("unhandledRejection") > 1) return;
			throw reason;
		};
		embeddedRejectionListener = listener;
		process.on("unhandledRejection", listener);
	}
	return () => {
		rejectionInterceptors.delete(interceptor);
		if (rejectionInterceptors.size === 0) removeEmbeddedRejectionListener();
	};
}

function removeEmbeddedRejectionListener(): void {
	if (!embeddedRejectionListener) return;
	process.off("unhandledRejection", embeddedRejectionListener);
	embeddedRejectionListener = undefined;
}

/**
 * Register a synchronous recovery command to print when the process exits
 * through an uncaught exception, an unhandled rejection, SIGTERM, or SIGHUP.
 * Providers are read once cleanup finishes, so they report what teardown left
 * behind: a session it saved or one it dropped.
 */
export function registerFatalRecoveryHint(provider: FatalRecoveryHintProvider): () => void {
	fatalRecoveryHintProviders.add(provider);
	return () => fatalRecoveryHintProviders.delete(provider);
}

function escapeFatalHintText(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, char => {
		const code = char.codePointAt(0) ?? 0;
		return `\\u${code.toString(16).padStart(4, "0")}`;
	});
}

function formatFatalRecoveryHints(providers: Iterable<FatalRecoveryHintProvider>): string {
	const lines: string[] = [];
	const seenCommands = new Set<string>();
	for (const provider of providers) {
		try {
			const hint = provider();
			if (!hint?.command || seenCommands.has(hint.command)) continue;
			seenCommands.add(hint.command);
			lines.push(`  ${escapeFatalHintText(hint.label)}: ${escapeFatalHintText(hint.command)}`);
		} catch (err) {
			logger.warn("Fatal recovery hint provider failed", { err });
		}
	}
	return lines.length > 0 ? `\n[Recovery]\n${lines.join("\n")}\n` : "";
}

function formatFatalError(label: string, err: Error): string {
	const name = err.name || "Error";
	const message = err.message || "(no message)";
	const stackLines = (err.stack || "").split("\n").slice(1);
	const formattedStack = stackLines.length > 0 ? `\n${stackLines.join("\n")}` : "";
	return `\n[${label}] ${name}: ${message}${formattedStack}\n`;
}

/**
 * Whether a terminal owner has declared the terminal gone, e.g. the TUI's
 * `#markTerminalDisconnected`. The owner sets this before raising SIGHUP itself,
 * so the signal handlers must not write afterwards: with stdout stalled, fd 2 is
 * a blocking, full pty, and a write there hangs in the kernel before the exit.
 */
let terminalDeclaredDead = false;

/**
 * Record that the terminal is gone, so signal exits stop writing to fd 2. The
 * `EIO` try/catch in {@link writeFinalReport} covers a descriptor revoked by an
 * outside hangup; it cannot cover a write that blocks on a full pty.
 */
export function declareTerminalDead(): void {
	terminalDeclaredDead = true;
}

/** Whether a terminal owner has already declared the terminal gone. */
export function isTerminalDeclaredDead(): boolean {
	return terminalDeclaredDead;
}

/** Write one final report to fd 2 after restoring the terminal; a revoked terminal is contained. */
function writeFinalReport(output: string): void {
	restoreTerminalStderr();
	try {
		fs.writeSync(2, output);
	} catch {}
}

let recoveryHintsWritten = false;

/**
 * Print the recovery commands at most once per process. Callers snapshot the
 * providers before cleanup, because a session's own cleanup unregisters its
 * provider, and call this after cleanup, because teardown can still save the
 * session or drop an empty one.
 */
function writeRecoveryHints(providers: readonly FatalRecoveryHintProvider[], heading = ""): void {
	if (recoveryHintsWritten) return;
	const hints = formatFatalRecoveryHints(providers);
	if (!hints) return;
	recoveryHintsWritten = true;
	writeFinalReport(`${heading}${hints}`);
}

async function exitAfterFatal(output: string, logMessage: string, err: Error, reason: Reason): Promise<never> {
	const hintProviders = [...fatalRecoveryHintProviders];
	// The forced exit backs up the pass deadline, waiting while a callback with
	// its own `deadlineMs` holds the pass open; that pass still ends at its deadline.
	const forceExit = (): void => {
		if (activePassDeadline?.extended()) {
			forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
			return;
		}
		writeRecoveryHints(hintProviders);
		exitProcess(1);
	};
	let forcedExit = setTimeout(forceExit, CLEANUP_DEADLINE_MS);
	try {
		// Cleanup callbacks run synchronously before runCleanup returns, so TUI
		// owners hand the cursor back before the fatal report is written.
		const cleanup = runCleanup(reason);
		writeFinalReport(output);
		logger.error(logMessage, { err });
		await cleanup;
		writeRecoveryHints(hintProviders);
	} finally {
		clearTimeout(forcedExit);
		exitProcess(1);
	}
}

/** Contain an EPIPE from an optional worker IPC `send()` (#2997, #9158). */
function handleWorkerSendEpipe(err: Error): boolean {
	if (!isIpcSendEpipe(err)) return false;
	logger.warn("Ignoring EPIPE from worker IPC send; optional subsystem will self-recover", { err });
	return true;
}

/**
 * Whether a process-level uncaught error is a contained Bun runtime fault
 * rather than fatal. A malformed advanced-serialization frame faults every
 * active advanced-IPC worker so its owner rejects in-flight work and recycles
 * the subprocess (oven-sh/bun#37287); the other quirks only log.
 */
function consultFatalInterceptors(err: Error): boolean {
	switch (isContainedRuntimeFault(err)) {
		case "worker-send-epipe":
			logger.warn("Ignoring EPIPE from worker IPC send; optional subsystem will self-recover", { err });
			return true;
		case "worker-ipc-deserialize":
			logger.warn("Malformed worker IPC frame; faulting active worker subsystems", { err });
			faultWorkerIpcChannels(err);
			return true;
		case "internal-socket-closed":
			logger.warn("Ignoring async ERR_SOCKET_CLOSED from node:net internals; socket owner recovers itself", {
				err,
			});
			return true;
		default:
			return false;
	}
}

/** Reports a caught top-level failure after terminal owners restore their display, then exits. */
export async function fatal(error: unknown): Promise<never> {
	const err = toError(error);
	const report = `${Bun.inspect(error, { colors: process.stderr.isTTY === true })}\n`;
	if (!Bun.isMainThread) {
		process.stderr.write(`${report}${formatFatalRecoveryHints(fatalRecoveryHintProviders)}`);
		// An explicit exit alone leaves the parent only `close` with code 1; this reaches its `error` listeners.
		reportError(err);
		process.exit(1);
	}
	return exitAfterFatal(report, "Fatal error", err, Reason.UNHANDLED_REJECTION);
}

/**
 * The `exit` listener cannot await: it starts the exit pass fire-and-forget so
 * exit-time cleanup runs even in hosts without {@link installProcessHandlers}.
 */
function flushCleanupOnExit(): void {
	void runCleanup(Reason.EXIT);
}

process.on("exit", flushCleanupOnExit);

let processHandlersInstalled = false;
/** Set by {@link exitCleanlyOnStopSignals}: SIGINT/SIGTERM exit 0 after cleanup. */
let stopSignalsAreRequests = false;

/**
 * For a long-running service, SIGINT and SIGTERM are how a supervisor asks it to
 * stop (a restart, `systemctl stop`, `docker stop`), not a failure: after the
 * usual cleanup pass the process exits 0 instead of 128 + the signal number.
 * SIGHUP keeps its code.
 */
export function exitCleanlyOnStopSignals(): void {
	stopSignalsAreRequests = true;
}

/**
 * Exit through a termination signal: clean up, print the recovery hints, exit.
 * The hint write is skipped once a terminal owner declared the terminal dead
 * ({@link declareTerminalDead}): a stalled stdout leaves fd 2 a full, blocking
 * pty, so the write would hang the process before the exit below.
 */
async function exitAfterSignal(reason: Reason, heading: string, exitCode: number): Promise<never> {
	const hintProviders = [...fatalRecoveryHintProviders];
	await runCleanup(reason);
	if (!terminalDeclaredDead) writeRecoveryHints(hintProviders, heading);
	exitProcess(exitCode);
}

/** Installs OMP's process-wide signal and fatal handlers for a CLI-owned process. */
export function installProcessHandlers(): void {
	if (processHandlersInstalled) return;
	processHandlersInstalled = true;
	removeEmbeddedRejectionListener();
	// Workers report failures through their own error listeners to the parent.
	if (!Bun.isMainThread) return;

	process
		.on("SIGINT", async () => {
			await runCleanup(Reason.SIGINT);
			exitProcess(stopSignalsAreRequests ? 0 : 130); // 128 + SIGINT (2)
		})
		.on("SIGUSR1", async () => {
			await openInspectorOnce();
		})
		.on("uncaughtException", async thrown => {
			// Expected cleanup is safe globally; unrelated synchronous errors stay fatal.
			if (hasExpectedCleanupMarker(thrown)) {
				logger.warn("Ignoring expected cleanup exception", { err: thrown });
				return;
			}
			const err = toError(thrown);
			if (consultFatalInterceptors(err)) return;
			await exitAfterFatal(
				formatFatalError("Uncaught Exception", err),
				"Uncaught exception",
				err,
				Reason.UNCAUGHT_EXCEPTION,
			);
		})
		.on("unhandledRejection", async reason => {
			const err = toError(reason);
			if (handleWorkerSendEpipe(err)) return;
			if (isExpectedCleanupError(reason)) {
				logger.warn("Ignoring expected cleanup rejection", { err });
				return;
			}
			if (interceptRejection(reason)) return;
			await exitAfterFatal(
				formatFatalError("Unhandled Rejection", err),
				"Unhandled rejection",
				err,
				Reason.UNHANDLED_REJECTION,
			);
		})
		.on("SIGTERM", async () => {
			// A stopped session otherwise leaves its last frame above the shell prompt.
			await exitAfterSignal(Reason.SIGTERM, "\n[Stopped by SIGTERM]", stopSignalsAreRequests ? 0 : 143); // 128 + SIGTERM (15)
		})
		.on("SIGHUP", async () => {
			// Same report as SIGTERM: the screen keeps the resume command.
			await exitAfterSignal(Reason.SIGHUP, "\n[Stopped by SIGHUP]", 129); // 128 + SIGHUP (1)
		});
}

/** Controls when a registered cleanup callback participates in cleanup passes. */
export interface CleanupRegistrationOptions {
	/**
	 * Run only on a real exit, never during a manual keep-alive cleanup. The
	 * registration remains armed when a keep-alive pass skips it.
	 */
	exitOnly?: boolean;
	/**
	 * How long a pass waits for this callback, when longer than the default 10 s
	 * cleanup deadline. It extends the pass only while the callback is pending.
	 */
	deadlineMs?: number;
	/**
	 * With `deadlineMs`: a line printed to stderr, with the remaining wait
	 * appended, if exit is still waiting on this callback once every other
	 * callback has finished (a terminal owner has then released the screen), or
	 * at the default 10 s deadline when another callback is still running.
	 * Nothing is printed when the callback finishes first.
	 */
	waitMessage?: string;
}

/**
 * Register a cleanup callback for manual passes and, when installed, process
 * shutdown.
 *
 * Registrations persist across keep-alive {@link cleanup} passes and run at
 * most once per pass. Set `exitOnly` for resources the continuing process still
 * holds (open databases, cached handles): keep-alive passes skip the callback
 * without consuming its registration, while the eventual real exit runs it.
 *
 * A callback registered during a running keep-alive pass joins future passes;
 * normal callbacks also run immediately for the current pass. Registrations
 * made during a real exit run immediately.
 *
 * Returns a function that permanently cancels the registration.
 */
export function register(
	id: string,
	callback: (reason: Reason) => void | Promise<void>,
	options: CleanupRegistrationOptions = {},
): () => void {
	const registration: CleanupRegistration = {
		id,
		callback,
		exitOnly: options.exitOnly ?? false,
		deadlineMs: options.deadlineMs,
		waitMessage: options.waitMessage,
		cancelled: false,
		lastPass: 0,
	};
	const cancel = (): void => {
		registration.cancelled = true;
		const index = callbackList.indexOf(registration);
		if (index >= 0) callbackList.splice(index, 1);
	};
	const invokeLate = (reason: Reason, keepAlive: boolean): void => {
		try {
			const pending = invokeCleanup(registration, reason, keepAlive, cleanupPass);
			if (!pending) return;
			const tracked = pending.catch(error => {
				const err = toError(error);
				logger.error("Cleanup callback failed", { err, id, stack: err.stack });
			});
			// Join the active pass so cleanup()/signal exits await it; after a
			// completed exit pass there is nothing left to join.
			activeLatePromises?.push(tracked);
			if (registration.deadlineMs !== undefined) {
				activePassDeadline?.extend(tracked, registration.deadlineMs, registration.waitMessage);
			}
		} catch (error) {
			const err = toError(error);
			logger.error("Cleanup callback failed", { err, id, stack: err.stack });
		}
	};

	if (cleanupStage === "idle") {
		callbackList.push(registration);
		return cancel;
	}

	const reason = activeCleanupReason ?? Reason.MANUAL;
	if (cleanupStage === "running" && activeCleanupKeepAlive) {
		// The current pass already snapshotted its callbacks. Keep the new owner
		// registered for future passes; normal callbacks also join this pass now.
		callbackList.push(registration);
		if (!registration.exitOnly) invokeLate(reason, true);
		return cancel;
	}

	// A real exit is running or complete. There is no later pass to arm for, so
	// invoke every late registration now, including exit-only callbacks.
	logger.debug("Cleanup already started; running late callback once", { id });
	invokeLate(reason, false);
	return cancel;
}

/**
 * Runs all cleanup callbacks without exiting, then re-arms the system so
 * resources opened afterwards are still cleaned at the eventual real exit.
 * Use this in workers or when you need to clean up but continue execution.
 */
export function cleanup(): Promise<void> {
	return runCleanup(Reason.MANUAL, true);
}

/** Controls how manual process shutdown handles terminal output. */
export interface QuitOptions {
	/** Wait for buffered stdout before exiting; disable after the terminal has disconnected. */
	drainStdout?: boolean;
}

/**
 * Waits (bounded) for buffered stdout to reach the terminal. Used before
 * process exit and before an exec-replace, where unflushed output would be
 * lost with the process image.
 */
export async function drainStdout(): Promise<void> {
	if (process.stdout.writableLength === 0) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	process.stdout.once("drain", resolve);
	await Promise.race([promise, Bun.sleep(5000)]);
}

/**
 * Exits with the host's real status. A successful (`0`) exit resolves past an
 * open extension-load guard window, naming the module that held it; a non-zero
 * code still routes through the guarded `process.exit` so a module cannot hide
 * a failure behind the guard (#ZYS-10217). `native` skips the guard entirely.
 */
function exitWithHostStatus(code: number, exitMode: "guarded" | "native"): never {
	if (exitMode === "native") return exitProcess(code);
	if (code === 0) {
		const windows = guardedExitWindows(process.exit as HardExitFn);
		if (windows) {
			reportInterceptedShutdown(windows);
			return exitProcess(code);
		}
	}
	return process.exit(code);
}

async function runQuit(code: number, exitMode: "guarded" | "native", options: QuitOptions = {}): Promise<void> {
	await runCleanup(Reason.MANUAL);
	// Workers: cleanup done, let the worker exit naturally (process.exit would kill the whole process).
	if (!Bun.isMainThread) return;
	if (options.drainStdout !== false) await drainStdout();
	exitWithHostStatus(code, exitMode);
}

/**
 * Runs all cleanup callbacks and exits with the host's real status. In the main
 * thread it waits for stdout drain unless disabled, then exits through
 * {@link exitWithHostStatus}; in workers it runs cleanup only.
 */
export function quit(code: number = 0, options: QuitOptions = {}): Promise<void> {
	return runQuit(code, "guarded", options);
}
