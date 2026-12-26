/**
 * Idle reload of the omp binary inside herdr or tmux.
 *
 * {@link decideBinaryReload} is the compare: the running executable against the
 * executable `$which("omp")` would launch now. {@link createBinaryHotReloadSubsystem}
 * polls that compare only while the session is idle; a change mid-turn is
 * deferred until the turn ends.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	$which,
	isCompiledBinary,
	isExecutable,
	stripWindowsExtendedLengthPathPrefix,
	WhichCachePolicy,
} from "@oh-my-pi/pi-utils";
import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import type { HotReloadSubsystem } from "./hot-reload";
import { readRemoteLatestOmp, resolveOmpRemoteTarget } from "./omp-remote-target";

/** How often an idle session asks what `$which("omp")` would launch. */
export const BINARY_HOT_RELOAD_POLL_MS = 2_000;

export interface BinaryReloadFacts {
	/** `realpath` of `process.execPath`. */
	runningPath: string;
	/** Executable `$which("omp")` would launch, when one can be named. */
	launchPath: string | undefined;
	launchExecutable: boolean;
	/** True only inside herdr or tmux. A plain terminal never auto-restarts. */
	inMultiplexer: boolean;
	/** `hotReload.binary`. Default on; the multiplexer gate still applies. */
	enabled: boolean;
}

export type BinaryReloadDecision = "relaunch" | "stay";

/**
 * Relaunch only when a newer executable is on PATH, the session is inside
 * herdr or tmux, and hot reload is enabled. A matching path, a missing or
 * non-executable launch path, a plain terminal, or a disabled setting stays.
 */
export function decideBinaryReload(facts: BinaryReloadFacts): BinaryReloadDecision {
	if (!facts.enabled || !facts.inMultiplexer) return "stay";
	if (!facts.launchPath || !facts.launchExecutable) return "stay";
	if (facts.runningPath === facts.launchPath) return "stay";
	return "relaunch";
}

/** True when herdr or tmux owns this session. Other multiplexers do not auto-restart. */
export function inHerdrOrTmuxSession(env: NodeJS.ProcessEnv = Bun.env): boolean {
	return hasMultiplexerSession("herdr", env) || hasMultiplexerSession("tmux", env);
}

/**
 * Auto-reload only for a compiled binary inside herdr or tmux, with the
 * setting on. A bun dev session's execPath is bun, which always differs from
 * `$which("omp")`; watching it would restart off the dev session every idle poll.
 */
export function shouldWatchBinaryReload(enabled: boolean, env: NodeJS.ProcessEnv = Bun.env): boolean {
	return enabled && isCompiledBinary() && inHerdrOrTmuxSession(env);
}

function commandName(filePath: string): string {
	const base = path.basename(filePath);
	return base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
}

/**
 * The executable a `$which` hit would launch, after `realpath` on both sides.
 *
 * A PATH entry whose realpath is still named `omp` launches that file. A mise
 * shim realpaths to the `mise` binary, not the install; `miseInstall` is what
 * `mise which omp` names. Without that install path the shim is not a launch
 * target — exec'ing the mise binary would not be omp, and comparing it to
 * `process.execPath` would differ on every poll.
 */
export function executableWhichWouldLaunch(
	whichPath: string,
	resolvedPath: string,
	miseInstall?: string,
): string | undefined {
	if (commandName(resolvedPath) === commandName(whichPath)) return resolvedPath;
	if (commandName(resolvedPath) !== "mise" || !miseInstall) return undefined;
	return miseInstall;
}

function realpathOr(filePath: string): string {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return filePath;
	}
}

/** `$which("omp")` with the cache bypassed, when that PATH entry is executable. */
export function resolveWhichOmp(): string | undefined {
	const whichPath = $which("omp", { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass });
	if (!whichPath || !isExecutable(whichPath)) return undefined;
	return whichPath;
}

/**
<<<<<<< HEAD
 * Symlink mise writes for the current omp install. The PATH shim stays a
 * symlink to the mise binary; this file is the binary that shim launches.
 */
export function miseLatestOmpPath(home: string): string {
	return path.join(
		home,
		".local",
		"share",
		"mise",
		"installs",
		"github-zachbornheimer-oh-my-pi",
		"build-latest",
		"omp",
	);
}

/**
 * `realpath` of {@link miseLatestOmpPath}. Undefined when the symlink is
 * missing or the target is not executable — then do not reload.
=======
 * The symlinks mise writes for the newest omp install. Installs tagged `build-<stamp>` feed `build-latest`; installs
 * tagged `<stamp>` alone feed `latest`. Which link is current changed when the tag scheme did, so a launch reads both.
 */
export function miseLatestOmpPaths(home: string): string[] {
	const installs = path.join(home, ".local", "share", "mise", "installs", "github-zachbornheimer-oh-my-pi");
	return [path.join(installs, "latest", "omp"), path.join(installs, "build-latest", "omp")];
}

/** The build stamp of an installed omp (`.../build-2026…/omp` and `.../2026…/omp` both give `2026…`), for ordering. */
function installStamp(installedOmp: string): string {
	return path.basename(path.dirname(installedOmp)).replace(/^build-/, "");
}

/**
 * `realpath` of the newest executable among {@link miseLatestOmpPaths}, ordered by build stamp. Undefined when no
 * link resolves to an executable — then do not reload.
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
 */
export function readMiseLatestOmp(
	home: string = os.homedir(),
	realpath: (filePath: string) => string = fs.realpathSync,
	executable: (filePath: string) => boolean = isExecutable,
): string | undefined {
<<<<<<< HEAD
	try {
		const resolved = realpath(miseLatestOmpPath(home));
		return executable(resolved) ? resolved : undefined;
	} catch {
		return undefined;
	}
=======
	const installs: string[] = [];
	for (const link of miseLatestOmpPaths(home)) {
		try {
			const target = realpath(link);
			if (executable(target)) installs.push(target);
		} catch {
			// A missing link is not an install; the other link may still name one.
		}
	}
	return installs.sort((a, b) => installStamp(b).localeCompare(installStamp(a)))[0];
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
}

/**
 * `realpath` of the omp a new launch should run.
 *
 * A long-lived shell's PATH often pins an older mise install ahead of the
<<<<<<< HEAD
 * shim. That pin is not the current version: when `build-latest/omp` exists
 * it wins. `$which("omp")` is only the fallback for an install that is not
 * mise. A mise shim is resolved to `build-latest/omp`. Undefined when neither
=======
 * shim. That pin is not the current version: the newest of mise's `latest/omp`
 * and `build-latest/omp` wins. `$which("omp")` is only the fallback for an
 * install that is not mise. Undefined when neither names an executable.
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
 * names an executable.
 */
export function resolveLiveOmpExecutable(): string | undefined {
	const miseInstall = readMiseLatestOmp();
	if (miseInstall) return miseInstall;
	const whichPath = resolveWhichOmp();
	if (!whichPath) return undefined;
	const resolved = realpathOr(whichPath);
	const launched = executableWhichWouldLaunch(whichPath, resolved);
	if (!launched || !isExecutable(launched)) return undefined;
	return launched;
}

/** `realpath` of the running executable, or the path itself when it is already gone. */
export function runningExecutablePath(execPath: string = process.execPath): string {
	return realpathOr(stripWindowsExtendedLengthPathPrefix(execPath));
}

/**
 * Live omp path for `/restart`, or undefined when this process is not a
 * compiled binary. A bun dev session must keep relaunching bun.
 *
<<<<<<< HEAD
 * Prefers `build-latest/omp` when the PATH entry realpaths to the mise binary,
=======
 * Prefers the newest mise install (see {@link readMiseLatestOmp}) when the PATH entry realpaths to the mise binary,
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
 * otherwise `realpath($which("omp"))`. Falls back to the PATH entry itself
 * when that symlink is missing.
 */
export function restartLiveExecutable(): string | undefined {
	if (!isCompiledBinary()) return undefined;
	return resolveLiveOmpExecutable() ?? resolveWhichOmp();
}

/**
 * Facts for one poll. A named remote host is compared to that host's
 * `build-latest/omp`. Otherwise a compiled session uses the local install.
 * A bun dev session must not jump to either.
 */
export async function readBinaryReloadFacts(
	env: NodeJS.ProcessEnv = Bun.env,
	enabled = true,
): Promise<BinaryReloadFacts> {
	const remote = resolveOmpRemoteTarget(env);
	const launchPath = !isCompiledBinary()
		? undefined
		: remote
			? await readRemoteLatestOmp(remote.host)
			: resolveLiveOmpExecutable();
	return {
		runningPath: runningExecutablePath(),
		launchPath,
		launchExecutable: launchPath !== undefined,
		inMultiplexer: inHerdrOrTmuxSession(env),
		enabled,
	};
}

export function createBinaryHotReloadSubsystem(options: {
	observe: () => BinaryReloadFacts | Promise<BinaryReloadFacts>;
	enabled?: () => boolean;
	restart: () => Promise<void>;
}): HotReloadSubsystem {
	return {
		id: "binary",
		source: "session",
		enabled: options.enabled,
		shouldReload: async () => decideBinaryReload(await options.observe()) === "relaunch",
		reload: options.restart,
		deferredMessage: "a newer omp is on PATH; restart deferred until the current turn ends",
		errorPrefix: "omp binary reload failed",
		stopBeforeReload: true,
	};
}
