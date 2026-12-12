/**
 * Idle reload of the omp binary.
 *
 * {@link launchTargetIsNewer} compares the running executable with the one a
 * new launch would run. {@link createBinaryHotReloadSubsystem} adapts that
 * compare to the hot-reload coordinator, which owns polling, idle deferral and
 * restart. The install catalog owns discovery and ranking.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { isCompiledBinary, isExecutable, stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils";
import { exec as execProcess } from "@oh-my-pi/pi-utils/ptree";
import type { HotReloadSubsystem } from "./hot-reload";
import { buildStamp, installFromWhich, resolveLaunchTarget, whichOmpPath } from "./omp-install";
import {
	absoluteRemoteInstallPath,
	REMOTE_INSTALL_READ_TIMEOUT_MS,
	resolveOmpRemoteTarget,
	sshReadLatestArgv,
} from "./omp-remote-target";

export { buildStamp, resolveLaunchTarget } from "./omp-install";

export interface BinaryReloadFacts {
	/** `realpath` of `process.execPath`. */
	runningPath: string;
	/** Executable a new launch would run, when one can be named. */
	launchTarget: string | undefined;
}

export type BinaryReloadDecision = "relaunch" | "stay";

/**
 * Relaunch when a launch target exists and is newer than the running
 * executable. Install directories carry a `YYYYMMDDHHMMSS` build stamp, so a
 * target stamped no newer than the running build is not an upgrade: a flipped
 * `latest` alias that resolves to an older release never moves the session
 * backwards and cannot ping-pong between aliases. Paths without a stamp (a
 * hand-copied binary) keep the plain inequality rule.
 */
export function decideBinaryReload(facts: BinaryReloadFacts): BinaryReloadDecision {
	return launchTargetIsNewer(facts.runningPath, facts.launchTarget) ? "relaunch" : "stay";
}

export function launchTargetIsNewer(runningPath: string, launchTarget: string | undefined): boolean {
	if (launchTarget === undefined || launchTarget === runningPath) return false;
	const targetStamp = buildStamp(launchTarget);
	const runningStamp = buildStamp(runningPath);
	if (targetStamp !== undefined && runningStamp !== undefined) return targetStamp > runningStamp;
	return true;
}

/**
 * The executable a `$which` hit would launch. A mise shim realpaths to the
 * `mise` binary, not the install, so it is not a launch target.
 */
export function whichLaunchTarget(whichPath: string, resolvedPath?: string): string | undefined {
	if (resolvedPath !== undefined) {
		return installFromResolved(whichPath, resolvedPath);
	}
	return installFromWhich(whichPath)?.path;
}

function installFromResolved(whichPath: string, resolvedPath: string): string | undefined {
	const base = (filePath: string) => {
		const name = filePath.split(/[\\/]/).pop() ?? filePath;
		return name.toLowerCase().endsWith(".exe") ? name.slice(0, -4) : name;
	};
	if (base(resolvedPath) !== base(whichPath)) return undefined;
	return isExecutable(resolvedPath) ? resolvedPath : undefined;
}

/**
 * Every place a new omp build can appear under the mise install root, as the
 * paths the catalog reads. A missing root yields the alias paths only, so a
 * caller can still name them.
 */
export function miseOmpCandidates(home: string = os.homedir()): string[] {
	const root = home + "/.local/share/mise/installs/github-zachbornheimer-oh-my-pi";
	const aliases = ["build-latest", "latest", "global"].map(alias => `${root}/${alias}/omp`);
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return aliases;
	}
	const named: Record<string, true> = {
		[`${root}/build-latest/omp`]: true,
		[`${root}/latest/omp`]: true,
		[`${root}/global/omp`]: true,
	};
	const found = entries.map(entry => `${root}/${entry}/omp`).filter(candidate => named[candidate] !== true);
	return [...aliases, ...found];
}

interface RankedCandidate {
	filePath: string;
	stamp: string | undefined;
	modified: number;
}

function isNewerCandidate(candidate: RankedCandidate, current: RankedCandidate): boolean {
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
 * `realpath` of the newest executable among the given candidates. The injected
 * readers exist so tests can rank without a filesystem; production reads the
 * mise install root.
 */
export function newestMiseOmp(
	home: string = os.homedir(),
	realpath: (filePath: string) => string = fs.realpathSync,
	executable: (filePath: string) => boolean = isExecutable,
	modified: (filePath: string) => number = filePath => fs.statSync(filePath).mtimeMs,
	candidates: (home: string) => readonly string[] = miseOmpCandidates,
): string | undefined {
	return newestOfInjected(home, realpath, executable, modified, candidates);
}
function newestOfInjected(
	home: string,
	realpath: (filePath: string) => string,
	executable: (filePath: string) => boolean,
	modified: (filePath: string) => number,
	candidates: (home: string) => readonly string[],
): string | undefined {
	let newest: RankedCandidate | undefined;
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
		const entry: RankedCandidate = { filePath: resolved, stamp: buildStamp(resolved), modified: mtime };
		if (newest === undefined || isNewerCandidate(entry, newest)) newest = entry;
	}
	return newest?.filePath;
}

/** `realpath` of the running executable, or the path itself when it is already gone. */
export function runningExecutablePath(execPath: string = process.execPath): string {
	const stripped = stripWindowsExtendedLengthPathPrefix(execPath);
	try {
		return fs.realpathSync(stripped);
	} catch {
		return stripped;
	}
}

/** Launch target for this poll: a named remote host's newest install, else the local install. */
async function resolveLaunchPath(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	if (!isCompiledBinary()) return undefined;
	const remote = resolveOmpRemoteTarget(env);
	return remote ? readRemoteInstall(remote.host) : resolveLaunchTarget();
}

/** Newest install on the named host. A failed or non-absolute read is no install. */
async function readRemoteInstall(host: string): Promise<string | undefined> {
	const result = await execProcess(sshReadLatestArgv(host), {
		timeout: REMOTE_INSTALL_READ_TIMEOUT_MS,
		allowNonZero: true,
		stderr: "full",
	});
	return absoluteRemoteInstallPath(result.exitCode ?? 1, result.stdout);
}

/** Facts for one poll; a bun dev session must not jump to an installed binary. */
export async function observeBinaryReload(env: NodeJS.ProcessEnv = Bun.env): Promise<BinaryReloadFacts> {
	return { runningPath: runningExecutablePath(), launchTarget: await resolveLaunchPath(env) };
}

/** Live omp path for `/restart`; undefined for a bun dev session, which relaunches bun. */
export function restartTarget(): string | undefined {
	if (!isCompiledBinary()) return undefined;
	return resolveLaunchTarget() ?? whichOmpPath();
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
		shouldReload: async () => {
			const facts = await options.observe();
			return launchTargetIsNewer(facts.runningPath, facts.launchTarget);
		},
		reload: options.restart,
		deferredMessage: "a newer omp is installed; restart deferred until the current turn ends",
		errorPrefix: "omp binary reload failed",
		stopBeforeReload: true,
	};
}
