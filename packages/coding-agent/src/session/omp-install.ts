/**
 * Local omp install catalog.
 *
 * The mise install root is the durable record of builds; alias symlinks are
 * just entries in it. Ranking lives here once: a stamped install outranks an
 * unstamped one, equal stamps fall back to mtime.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, isExecutable, WhichCachePolicy } from "@oh-my-pi/pi-utils";

const MISE_OMP_PLUGIN = "github-zachbornheimer-oh-my-pi";
const BUILD_STAMP = /^(?:build-)?(\d{14})(?:-|$)/;

export interface OmpInstall {
	readonly path: string;
	readonly stamp: string | undefined;
	readonly modifiedMs: number;
}

/** Build timestamp encoded in an install directory name (`build-YYYYMMDDHHMMSS-…` or `YYYYMMDDHHMMSS-…`). */
export function buildStamp(filePath: string): string | undefined {
	return BUILD_STAMP.exec(path.basename(path.dirname(filePath)))?.[1];
}

export function installIsNewer(candidate: OmpInstall, current: OmpInstall): boolean {
	if (candidate.stamp !== undefined && current.stamp !== undefined) {
		return candidate.stamp === current.stamp
			? candidate.modifiedMs > current.modifiedMs
			: candidate.stamp > current.stamp;
	}
	if (candidate.stamp !== undefined) return true;
	if (current.stamp !== undefined) return false;
	return candidate.modifiedMs > current.modifiedMs;
}

export function newerInstall(installs: readonly OmpInstall[]): OmpInstall | undefined {
	let newest: OmpInstall | undefined;
	for (const install of installs) {
		if (newest === undefined || installIsNewer(install, newest)) newest = install;
	}
	return newest;
}

function commandName(filePath: string): string {
	const base = path.basename(filePath);
	return base.toLowerCase().endsWith(".exe") ? base.slice(0, -4) : base;
}

function realpathIfPresent(filePath: string): string | undefined {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return undefined;
	}
}

function modifiedMsOf(filePath: string): number {
	try {
		return fs.statSync(filePath).mtimeMs;
	} catch {
		return 0;
	}
}

function asInstall(filePath: string): OmpInstall {
	return { path: filePath, stamp: buildStamp(filePath), modifiedMs: modifiedMsOf(filePath) };
}

export function miseInstallRoot(home: string): string {
	return path.join(home, ".local", "share", "mise", "installs", MISE_OMP_PLUGIN);
}

/**
 * Every place a new omp build can appear. `fork install` repoints `latest`,
 * other install paths repoint `build-latest`, and `mise install`/`mise use -g`
 * create a version directory and repoint `global`. The installed version
 * directories themselves are the durable record, so one directory read covers
 * the aliases and the versions.
 */
export function readMiseOmpInstalls(home: string = os.homedir()): OmpInstall[] {
	const root = miseInstallRoot(home);
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return [];
	}
	const seen = new Set<string>();
	const installs: OmpInstall[] = [];
	for (const entry of entries) {
		const resolved = realpathIfPresent(path.join(root, entry, "omp"));
		if (resolved === undefined || seen.has(resolved) || !isExecutable(resolved)) continue;
		seen.add(resolved);
		installs.push(asInstall(resolved));
	}
	return installs;
}

/** `$which("omp")` with the cache bypassed, when that PATH entry is executable. */
export function whichOmpPath(): string | undefined {
	const whichPath = $which("omp", { requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass });
	return whichPath && isExecutable(whichPath) ? whichPath : undefined;
}

/**
 * The executable a `$which` hit would launch. A mise shim realpaths to the
 * `mise` binary, not the install, so it is not a launch target.
 */
export function installFromWhich(whichPath: string): OmpInstall | undefined {
	const resolved = realpathIfPresent(whichPath);
	if (resolved === undefined || commandName(resolved) !== commandName(whichPath)) return undefined;
	if (!isExecutable(resolved)) return undefined;
	return asInstall(resolved);
}

export function resolveLaunchInstall(home: string = os.homedir()): OmpInstall | undefined {
	const fromMise = newerInstall(readMiseOmpInstalls(home));
	if (fromMise !== undefined) return fromMise;
	const whichPath = whichOmpPath();
	return whichPath === undefined ? undefined : installFromWhich(whichPath);
}

/**
 * `realpath` of the omp a new launch should run. The newest mise install wins
 * over a long-lived shell's older PATH pin; `$which("omp")` is the fallback for
 * installs that are not mise.
 */
export function resolveLaunchTarget(home: string = os.homedir()): string | undefined {
	return resolveLaunchInstall(home)?.path;
}
