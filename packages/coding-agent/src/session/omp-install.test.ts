import { describe, expect, it } from "bun:test";
import { buildStamp, installIsNewer, newerInstall, type OmpInstall } from "./omp-install";

function install(path: string, stamp: string | undefined, modifiedMs: number): OmpInstall {
	return { path, stamp, modifiedMs };
}

describe("install catalog ranking", () => {
	it("reads a build stamp with or without the release prefix", () => {
		expect(buildStamp("/installs/20261204180234-09c97cb/omp")).toBe("20261204180234");
		expect(buildStamp("/installs/build-20261204010449-aa144e7/omp")).toBe("20261204010449");
		expect(buildStamp("/usr/local/bin/omp")).toBeUndefined();
	});

	it("ranks a newer stamp above an older one and never backwards", () => {
		const older = install("/old/omp", "20261204170413", 9);
		const newer = install("/new/omp", "20261205090000", 1);
		expect(installIsNewer(newer, older)).toBe(true);
		expect(installIsNewer(older, newer)).toBe(false);
	});

	it("breaks an equal stamp by mtime and lets a stamp outrank an unstamped copy", () => {
		const first = install("/a/omp", "20261204180234", 1);
		const later = install("/b/omp", "20261204180234", 2);
		const unstamped = install("/copy/omp", undefined, 99);
		expect(installIsNewer(later, first)).toBe(true);
		expect(installIsNewer(first, later)).toBe(false);
		expect(installIsNewer(first, unstamped)).toBe(true);
		expect(installIsNewer(unstamped, first)).toBe(false);
	});

	it("returns the single newest install", () => {
		const chosen = newerInstall([
			install("/old/omp", "20261204170413", 0),
			install("/new/omp", "20261205090000", 0),
			install("/copy/omp", undefined, 5),
		]);
		expect(chosen?.path).toBe("/new/omp");
		expect(newerInstall([])).toBeUndefined();
	});
});
