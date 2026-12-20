/**
 * Idle reload of the omp binary.
 *
 * {@link decideBinaryReload} compares the running executable with the one a new
 * launch would run. {@link createBinaryHotReloadSubsystem} adapts that compare
 * to the hot-reload coordinator, which owns polling, idle deferral and restart.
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

export interface BinaryReloadFacts {
	/** `realpath` of `process.execPath`. */
	runningPath: string;
	/** Executable a new launch would run, when one can be named. */
	launchTarget: string | undefined;
}

export type BinaryReloadDecision = "relaunch" | "stay";

/** Relaunch when a launch target exists and differs from the running executable. */
export function decideBinaryReload(facts: BinaryReloadFacts): BinaryReloadDecision {
	if (facts.launchTarget === undefined || facts.launchTarget === facts.runningPath) return "stay";
	return "relaunch";
}

function commandName(filePath: string): string {
	const base = path.basename(filePath);
	return base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
}

function realpathOr(filePath: string): string {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return filePath;
	}
}

/** `$which("omp")` with the cache bypassed, when that PATH entry is executable. */
function resolveWhichOmp(): string | undefined {
	const whichPath = $which("omp", { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass });
	return whichPath && isExecutable(whichPath) ? whichPath : undefined;
}

/**
 * The executable a `$which` hit would launch. A mise shim realpaths to the
 * `mise` binary, not the install, so it is not a launch target.
 */
export function whichLaunchTarget(whichPath: string, resolvedPath: string = realpathOr(whichPath)): string | undefined {
	if (commandName(resolvedPath) !== commandName(whichPath)) return undefined;
	return isExecutable(resolvedPath) ? resolvedPath : undefined;
}

/** mise aliases a fork install may update for the current omp build. */
function miseOmpAliases(home: string): string[] {
	const installs = path.join(home, ".local", "share", "mise", "installs", "github-zachbornheimer-oh-my-pi");
	return [path.join(installs, "build-latest", "omp"), path.join(installs, "latest", "omp")];
}

/**
 * `realpath` of the newest executable among the mise aliases. `fork install`
 * updates `latest`; other install paths update `build-latest`, so trusting
 * either alias alone pins the older build. Undefined when no alias names an
 * executable.
 */
export function newestMiseOmp(
	home: string = os.homedir(),
	realpath: (filePath: string) => string = fs.realpathSync,
	executable: (filePath: string) => boolean = isExecutable,
	modified: (filePath: string) => number = filePath => fs.statSync(filePath).mtimeMs,
): string | undefined {
	let newest: { filePath: string; modified: number } | undefined;
	for (const alias of miseOmpAliases(home)) {
		let resolved: string;
		try {
			resolved = realpath(alias);
		} catch {
			continue;
		}
		if (!executable(resolved)) continue;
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
 * `realpath` of the omp a new launch should run. The newest mise alias wins
 * over a long-lived shell's older PATH pin; `$which("omp")` is the fallback for
 * installs that are not mise. Undefined when neither names an executable.
 */
export function resolveLaunchTarget(home: string = os.homedir()): string | undefined {
	const mise = newestMiseOmp(home);
	if (mise !== undefined) return mise;
	const whichPath = resolveWhichOmp();
	return whichPath === undefined ? undefined : whichLaunchTarget(whichPath);
}

/** Live omp path for `/restart`; undefined for a bun dev session, which relaunches bun. */
export function restartTarget(): string | undefined {
	if (!isCompiledBinary()) return undefined;
	return resolveLaunchTarget() ?? resolveWhichOmp();
}

/** `realpath` of the running executable, or the path itself when it is already gone. */
export function runningExecutablePath(execPath: string = process.execPath): string {
	return realpathOr(stripWindowsExtendedLengthPathPrefix(execPath));
}

/** Launch target for this poll: a named remote host's `build-latest/omp`, else the local install. */
async function resolveLaunchPath(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	if (!isCompiledBinary()) return undefined;
	const remote = resolveOmpRemoteTarget(env);
	return remote ? readRemoteLatestOmp(remote.host) : resolveLaunchTarget();
}

/** Facts for one poll; a bun dev session must not jump to an installed binary. */
export async function observeBinaryReload(env: NodeJS.ProcessEnv = Bun.env): Promise<BinaryReloadFacts> {
	return { runningPath: runningExecutablePath(), launchTarget: await resolveLaunchPath(env) };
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
