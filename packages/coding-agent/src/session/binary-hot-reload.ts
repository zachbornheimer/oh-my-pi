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

/** Build timestamp encoded in an install directory name (`build-YYYYMMDDHHMMSS-…` or `YYYYMMDDHHMMSS-…`). */
export function buildStamp(filePath: string): string | undefined {
	const directory = path.basename(path.dirname(filePath));
	return /^(?:build-)?(\d{14})(?:-|$)/.exec(directory)?.[1];
}

/**
 * Relaunch when a launch target exists and is newer than the running
 * executable. Install directories carry a `YYYYMMDDHHMMSS` build stamp, so a
 * target stamped no newer than the running build is not an upgrade: a flipped
 * `latest` alias that resolves to an older release never moves the session
 * backwards and cannot ping-pong between aliases. Paths without a stamp (a
 * hand-copied binary) keep the plain inequality rule.
 */
export function decideBinaryReload(facts: BinaryReloadFacts): BinaryReloadDecision {
	if (facts.launchTarget === undefined || facts.launchTarget === facts.runningPath) return "stay";
	const targetStamp = buildStamp(facts.launchTarget);
	const runningStamp = buildStamp(facts.runningPath);
	if (targetStamp !== undefined && runningStamp !== undefined) {
		return targetStamp > runningStamp ? "relaunch" : "stay";
	}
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

/** mise install root for the omp fork. */
function miseInstallsRoot(home: string): string {
	return path.join(home, ".local", "share", "mise", "installs", "github-zachbornheimer-oh-my-pi");
}

/**
 * Every place a new omp build can appear. `fork install` repoints `latest`,
 * other install paths repoint `build-latest`, and `mise install`/`mise use -g`
 * create a version directory and repoint `global` — so watching only the two
 * shell aliases leaves a mise-installed build invisible. The installed version
 * directories themselves are the durable record of a new build.
 */
export function miseOmpCandidates(home: string = os.homedir()): string[] {
	const root = miseInstallsRoot(home);
	const candidates = ["build-latest", "latest", "global"].map(alias => path.join(root, alias, "omp"));
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return candidates;
	}
	for (const entry of entries) candidates.push(path.join(root, entry, "omp"));
	return candidates;
}

interface InstallCandidate {
	filePath: string;
	stamp: string | undefined;
	modified: number;
}

/** A stamped install outranks an unstamped one; equal stamps fall back to mtime. */
function isNewerInstall(candidate: InstallCandidate, current: InstallCandidate): boolean {
	if (candidate.stamp !== undefined && current.stamp !== undefined) {
		return candidate.stamp === current.stamp
			? candidate.modified > current.modified
			: candidate.stamp > current.stamp;
	}
	if (candidate.stamp !== undefined) return true;
	if (current.stamp !== undefined) return false;
	return candidate.modified > current.modified;
}

/**
 * `realpath` of the newest executable among the mise aliases and installed
 * versions. Undefined when no candidate names an executable.
 */
export function newestMiseOmp(
	home: string = os.homedir(),
	realpath: (filePath: string) => string = fs.realpathSync,
	executable: (filePath: string) => boolean = isExecutable,
	modified: (filePath: string) => number = filePath => fs.statSync(filePath).mtimeMs,
	candidates: (home: string) => readonly string[] = miseOmpCandidates,
): string | undefined {
	let newest: InstallCandidate | undefined;
	const seen = new Set<string>();
	for (const candidate of candidates(home)) {
		let resolved: string;
		try {
			resolved = realpath(candidate);
		} catch {
			continue;
		}
		if (seen.has(resolved) || !executable(resolved)) continue;
		seen.add(resolved);
		let mtime = 0;
		try {
			mtime = modified(resolved);
		} catch {
			// A vanished target loses to one with a timestamp.
		}
		const entry: InstallCandidate = { filePath: resolved, stamp: buildStamp(resolved), modified: mtime };
		if (newest === undefined || isNewerInstall(entry, newest)) newest = entry;
	}
	return newest?.filePath;
}

/**
 * `realpath` of the omp a new launch should run. The newest mise install wins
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

/** Launch target for this poll: a named remote host's newest install, else the local install. */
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
		deferredMessage: "a newer omp is installed; restart deferred until the current turn ends",
		errorPrefix: "omp binary reload failed",
		stopBeforeReload: true,
	};
}
