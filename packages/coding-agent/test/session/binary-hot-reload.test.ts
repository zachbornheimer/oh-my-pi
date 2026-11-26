import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { resolveRestartEntryCmd, resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import {
	type BinaryReloadDecision,
	type BinaryReloadFacts,
	createBinaryHotReloadSubsystem,
	decideBinaryReload,
	executableWhichWouldLaunch,
	miseLatestOmpPaths,
	readMiseLatestOmp,
} from "../../src/session/binary-hot-reload";
import { HotReloadCoordinator } from "../../src/session/hot-reload";
import {
	DEFAULT_OMP_REMOTE_HOST,
	REMOTE_LATEST_OMP_COMMAND,
	REMOTE_OMP_EXEC,
	remoteRestartArgv,
	resolveOmpRemoteTarget,
	sshReadLatestArgv,
	parseRemoteLatestOmp,
} from "../../src/session/omp-remote-target";

const runningExecutable = "/installs/build-old/omp";
const replacementExecutable = "/installs/build-new/omp";

/** Baseline reload facts; each decision case overrides the single guard it exercises. */
const reloadFacts: BinaryReloadFacts = {
	runningPath: runningExecutable,
	launchPath: replacementExecutable,
	inMultiplexer: true,
	enabled: true,
	runningImageReplaced: false,
};

const home = "/Users/me";
const installs = `${home}/.local/share/mise/installs/github-zachbornheimer-oh-my-pi`;
const stampedBuild = `${installs}/20261125213518-ad9206d-e5718a3/omp`;
const prefixedBuild = `${installs}/build-20261124171500-8829553-resumefix/omp`;
const newerPrefixedBuild = `${installs}/build-20261126010101-abc1234-def5678/omp`;

/**
 * Simulates mise's `latest/omp` and `build-latest/omp` links against named
 * targets. A link absent from `targets` throws, the way `realpath` fails on a
 * missing symlink, so discovery exercises the same missing-link path.
 */
function readInstalledTarget(
	targets: Record<string, string>,
	executable: (target: string) => boolean = () => true,
): string | undefined {
	return readMiseLatestOmp(
		home,
		link => {
			const target = targets[link];
			if (target === undefined) throw new Error(`missing fixture link: ${link}`);
			return target;
		},
		executable,
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("binary reload decision", () => {
	it.each<[string, Partial<BinaryReloadFacts>, BinaryReloadDecision]>([
		["a launch path that differs from the running executable", {}, "relaunch"],
		["a launch path equal to the running executable", { launchPath: runningExecutable }, "stay"],
		["a plain terminal rather than herdr or tmux", { inMultiplexer: false }, "stay"],
		["hot reload disabled", { enabled: false }, "stay"],
		["a launch path that is not executable", { launchPath: undefined }, "stay"],
		["a running image replaced in place under the same path", { runningPath: replacementExecutable, launchPath: replacementExecutable, runningImageReplaced: true }, "relaunch"],
		["no launch path at all", { launchPath: undefined }, "stay"],
	])("%s", (_name, overrides, expected) => {
		expect(decideBinaryReload({ ...reloadFacts, ...overrides })).toBe(expected);
	});
});

describe("mise installation discovery", () => {
	it("marks both install links mise writes, so either tag scheme is read", () => {
		expect(miseLatestOmpPaths(home)).toEqual([`${installs}/latest/omp`, `${installs}/build-latest/omp`]);
	});

	it.each<[string, string, string]>([
		[stampedBuild, prefixedBuild, stampedBuild],
		[stampedBuild, newerPrefixedBuild, newerPrefixedBuild],
	])("picks the newer build stamp across tag formats: %s vs %s", (latestLink, buildLatestLink, expected) => {
		expect(
			readInstalledTarget({
				[`${installs}/latest/omp`]: latestLink,
				[`${installs}/build-latest/omp`]: buildLatestLink,
			}),
		).toBe(expected);
	});

	it("ignores an unexecutable link, uses the only resolving link, and returns none when nothing resolves", () => {
		expect(
			readInstalledTarget(
				{ [`${installs}/latest/omp`]: stampedBuild, [`${installs}/build-latest/omp`]: prefixedBuild },
				target => target !== stampedBuild,
			),
		).toBe(prefixedBuild);
		expect(readInstalledTarget({ [`${installs}/build-latest/omp`]: prefixedBuild })).toBe(prefixedBuild);
		expect(readInstalledTarget({})).toBeUndefined();
	});

	it("launches the install a mise shim names, not the mise binary it realpaths to", () => {
		const shim = `${home}/.local/share/mise/shims/omp`;
		const mise = "/opt/homebrew/bin/mise";
		const install = `${installs}/build-new/omp`;
		expect(executableWhichWouldLaunch(shim, mise)).toBeUndefined();
		expect(executableWhichWouldLaunch("/usr/local/bin/omp", runningExecutable)).toBe(runningExecutable);
		expect(executableWhichWouldLaunch(shim, mise, install)).toBe(install);
		expect(decideBinaryReload({ ...reloadFacts, launchPath: install })).toBe("relaunch");
		expect(decideBinaryReload({ ...reloadFacts, runningPath: install, launchPath: install })).toBe("stay");
	});
});

describe("idle reload lifecycle", () => {
	it("defers a mid-turn change until the turn ends, then restarts once and releases its subscription", async () => {
		let busy = true;
		let restarts = 0;
		const notices: string[] = [];
		const idle = new Set<() => void>();
		const coordinator = new HotReloadCoordinator({
			subsystems: [
				createBinaryHotReloadSubsystem({
					observe: () => reloadFacts,
					restart: async () => {
						restarts += 1;
					},
				}),
			],
			isBusy: () => busy,
			onIdle: listener => {
				idle.add(listener);
				return () => {
					idle.delete(listener);
				};
			},
			notify: (_level, message) => {
				notices.push(message);
			},
			pollIntervalMs: 3_600_000,
		});
		try {
			await coordinator.start();
			await coordinator.poll();
			expect(restarts).toBe(0);
			expect(notices).toEqual(["a newer omp is on PATH; restart deferred until the current turn ends"]);

			busy = false;
			for (const listener of idle) listener();
			await coordinator.poll();

			expect(restarts).toBe(1);
			expect(idle.size).toBe(0);
		} finally {
			coordinator.stop();
		}
	});
});

describe("restart and worker commands", () => {
	it("restarts a compiled session onto the live binary and leaves workers on the running one", () => {
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
		vi.spyOn(utils, "isExecutable").mockReturnValue(true);

		expect(resolveRestartEntryCmd(replacementExecutable)).toEqual([replacementExecutable]);
		expect(resolveWorkerSpawnCmd("__omp_worker")).toEqual({ cmd: [process.execPath, "__omp_worker"] });
	});

	it("does not point a bun dev restart at the installed binary", () => {
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
		vi.spyOn(utils, "isExecutable").mockReturnValue(true);

		expect(resolveRestartEntryCmd(replacementExecutable)[0]).toBe(process.execPath);
		expect(resolveRestartEntryCmd(replacementExecutable)).not.toContain(replacementExecutable);
	});
});

describe("remote restart routing", () => {
	it("stays local unless OMP_REMOTE names a host, and resolves the same on any host", () => {
		for (const value of ["", "0", "false"]) {
			expect(resolveOmpRemoteTarget({ OMP_REMOTE: value }, "darwin")).toBeUndefined();
		}
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1", OMP_REMOTE_ACTIVE: "1" }, "darwin")).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1" }, "darwin")?.host).toBe(DEFAULT_OMP_REMOTE_HOST);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "true", OMP_REMOTE_HOST: "fleet.example" }, "darwin")?.host).toBe(
			"fleet.example",
		);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "auto" }, "darwin")?.host).toBe(DEFAULT_OMP_REMOTE_HOST);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "box.example" }, "darwin")?.host).toBe("box.example");
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1" }, "linux")).toBeUndefined();
	});

	it("reads the remote build-latest over a constant ssh and hops there on restart", () => {
		const host = "backend.ai.lan.zachandaj.com";
		const remoteInstall = `${installs}/build-new/omp`;
		const argv = sshReadLatestArgv(host);
		expect(argv[0]).toBe("ssh");
		expect(argv.at(-1)).toBe(REMOTE_LATEST_OMP_COMMAND);
		expect(parseRemoteLatestOmp(0, `${remoteInstall}\n`)).toBe(remoteInstall);
		expect(parseRemoteLatestOmp(1, "")).toBeUndefined();
		expect(decideBinaryReload({ ...reloadFacts, launchPath: remoteInstall })).toBe("relaunch");

		const restart = remoteRestartArgv(host, ["--restore", "/tmp/session.jsonl"]);
		expect(restart[0]).toBe("ssh");
		expect(restart).not.toContain(process.execPath);
		expect(restart.at(-1)).toContain("OMP_REMOTE_ACTIVE=1");
		expect(restart.at(-1)).toContain(REMOTE_OMP_EXEC);
		expect(restart.at(-1)).toContain("'--restore'");
	});
});
