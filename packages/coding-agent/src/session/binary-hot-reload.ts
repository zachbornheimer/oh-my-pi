/**
 * Idle reload of the omp binary.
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
	/** `hotReload.binary`. Default on. */
	enabled: boolean;
}

export type BinaryReloadDecision = "relaunch" | "stay";

/**
 * Relaunch when the executable a new launch would run differs from the running
 * one and hot reload is enabled. A matching path, a missing or non-executable
 * launch path, or a disabled setting stays.
 */
export function decideBinaryReload(facts: BinaryReloadFacts): BinaryReloadDecision {
	if (!facts.enabled) return "stay";
	if (!facts.launchPath || !facts.launchExecutable) return "stay";
	if (facts.runningPath === facts.launchPath) return "stay";
	return "relaunch";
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

/** mise aliases a fork install may update for the current omp build. */
export function miseOmpAliasPaths(home: string): string[] {
	const installs = path.join(home, ".local", "share", "mise", "installs", "github-zachbornheimer-oh-my-pi");
	return [path.join(installs, "build-latest", "omp"), path.join(installs, "latest", "omp")];
}

/**
 * `realpath` of the newest executable among the mise aliases. `fork install`
 * updates `latest`; other install paths update `build-latest`, so trusting
 * either alias alone pins the older build. Undefined when no alias names an
 * executable.
 */
export function readMiseLatestOmp(
	home: string = os.homedir(),
	realpath: (filePath: string) => string = fs.realpathSync,
	executable: (filePath: string) => boolean = isExecutable,
	modified: (filePath: string) => number = filePath => fs.statSync(filePath).mtimeMs,
): string | undefined {
	let newest: { filePath: string; modified: number } | undefined;
	for (const alias of miseOmpAliasPaths(home)) {
		let resolved: string;
		try {
			resolved = realpath(alias);
			if (!executable(resolved)) continue;
		} catch {
			continue;
		}
		let mtime = 0;
		try {
			mtime = modified(resolved);
		} catch {
			// A vanished target loses to one with a timestamp.
		}
		if (!newest || mtime > newest.modified) newest = { filePath: resolved, modified: mtime };
	}
	return newest?.filePath;
}

/**
 * `realpath` of the omp a new launch should run.
 *
 * A long-lived shell's PATH often pins an older mise install ahead of the
 * shim. That pin is not the current version: the newest mise alias wins.
 * `$which("omp")` is only the fallback for an install that is not mise. A mise
 * shim is resolved to the newest alias. Undefined when neither names an
 * executable.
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
 * Prefers `build-latest/omp` when the PATH entry realpaths to the mise binary,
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
