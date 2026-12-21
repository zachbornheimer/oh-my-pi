import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { resolveRestartEntryCmd, resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import {
	buildStamp,
	createBinaryHotReloadSubsystem,
	decideBinaryReload,
	miseOmpCandidates,
	newestMiseOmp,
	whichLaunchTarget,
	type BinaryReloadFacts,
} from "../../src/session/binary-hot-reload";
import { HotReloadCoordinator } from "../../src/session/hot-reload";
import {
	DEFAULT_OMP_REMOTE_HOST,
	REMOTE_LATEST_OMP_COMMAND,
	REMOTE_OMP_EXEC,
	parseRemoteLatestOmp,
	remoteRestartArgv,
	resolveOmpRemoteTarget,
	sshReadLatestArgv,
} from "../../src/session/omp-remote-target";

const running = "/installs/build-old/omp";
const newer = "/installs/build-new/omp";

const installRoot = "/Users/me/.local/share/mise/installs/github-zachbornheimer-oh-my-pi";
const olderBuild = `${installRoot}/20261204170413-211e18d-c5b57ed/omp`;
const runningBuild = `${installRoot}/20261204180234-09c97cb-b64d733/omp`;
const nextBuild = `${installRoot}/20261205090000-aaaaaaaa-bbbbbbb/omp`;

function reloadFacts(overrides: Partial<BinaryReloadFacts> = {}): BinaryReloadFacts {
	return { runningPath: running, launchTarget: newer, ...overrides };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("buildStamp", () => {
	it("reads the build timestamp from a version directory, with or without the release prefix", () => {
		expect(buildStamp(runningBuild)).toBe("20261204180234");
		expect(buildStamp(`${installRoot}/build-20261204010449-aa144e7-544e4bf/omp`)).toBe("20261204010449");
		expect(buildStamp("/usr/local/bin/omp")).toBeUndefined();
	});
});

describe("decideBinaryReload", () => {
	it("relaunches when the launch target differs from the running binary", () => {
		expect(decideBinaryReload(reloadFacts())).toBe("relaunch");
	});

	it("stays when the launch target matches the running binary", () => {
		expect(decideBinaryReload(reloadFacts({ launchTarget: running }))).toBe("stay");
	});

	it("stays when no launch target is known", () => {
		expect(decideBinaryReload(reloadFacts({ launchTarget: undefined }))).toBe("stay");
	});

	it("relaunches onto a strictly newer build", () => {
		expect(decideBinaryReload({ runningPath: runningBuild, launchTarget: nextBuild })).toBe("relaunch");
	});

	it("never relaunches backwards onto an older build a flipped alias resolves to", () => {
		expect(decideBinaryReload({ runningPath: runningBuild, launchTarget: olderBuild })).toBe("stay");
	});

	it("stays for a different path carrying the same build stamp", () => {
		const copy = `${installRoot}/20261204180234-bbbbbbb-ccccccc/omp`;
		expect(decideBinaryReload({ runningPath: runningBuild, launchTarget: copy })).toBe("stay");
	});
});

describe("whichLaunchTarget", () => {
	it("does not treat a mise shim's realpath as the omp binary it would launch", () => {
		const shim = "/Users/me/.local/share/mise/shims/omp";
		expect(whichLaunchTarget(shim, "/opt/homebrew/bin/mise")).toBeUndefined();
	});

	it("returns the resolved PATH entry when it is still omp", () => {
		vi.spyOn(utils, "isExecutable").mockReturnValue(true);
		expect(whichLaunchTarget("/usr/local/bin/omp", running)).toBe(running);
	});
});

describe("newestMiseOmp", () => {
	const candidates = () => [
		`${installRoot}/build-latest/omp`,
		`${installRoot}/latest/omp`,
		`${installRoot}/global/omp`,
		olderBuild,
		nextBuild,
	];
	const resolveStaleAlias = (filePath: string) => {
		if (filePath.includes("build-latest")) return olderBuild;
		if (filePath.includes("latest")) return runningBuild;
		if (filePath.includes("global")) return runningBuild;
		return filePath;
	};

	it("picks the newest stamped install even when every alias is stale", () => {
		expect(
			newestMiseOmp(
				"/Users/me",
				resolveStaleAlias,
				() => true,
				() => 0,
				candidates,
			),
		).toBe(nextBuild);
	});

	it("dedupes aliases that resolve to the same install", () => {
		const seen: string[] = [];
		const target = newestMiseOmp(
			"/Users/me",
			filePath => {
				seen.push(filePath);
				return runningBuild;
			},
			() => true,
			() => 0,
			candidates,
		);
		expect(target).toBe(runningBuild);
		expect(seen).toHaveLength(5);
	});

	it("prefers a stamped install over an unstamped copy and falls back to mtime for equals", () => {
		const unstamped = "/Users/me/bin/omp";
		const target = newestMiseOmp(
			"/Users/me",
			filePath => filePath,
			() => true,
			filePath => (filePath === olderBuild ? 2 : 1),
			() => [unstamped, olderBuild],
		);
		expect(target).toBe(olderBuild);
	});

	it("returns undefined when no candidate names an executable", () => {
		expect(
			newestMiseOmp(
				"/Users/me",
				() => {
					throw new Error("missing");
				},
				() => true,
			),
		).toBeUndefined();
	});
});

describe("miseOmpCandidates", () => {
	it("finds a version directory that mise installed without repointing an alias", () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mise-"));
		const root = path.join(home, ".local", "share", "mise", "installs", "github-zachbornheimer-oh-my-pi");
		const installed = path.join(root, "20261204180234-09c97cb-b64d733");
		fs.mkdirSync(installed, { recursive: true });
		fs.writeFileSync(path.join(installed, "omp"), "", { mode: 0o755 });

		const found = miseOmpCandidates(home);
		expect(found).toContain(path.join(installed, "omp"));
		expect(
			newestMiseOmp(
				home,
				fs.realpathSync,
				() => true,
				() => 0,
			),
		).toBe(path.join(installed, "omp"));
	});
});

describe("HotReloadCoordinator", () => {
	it("defers a mid-turn change until the turn ends", async () => {
		let busy = true;
		let restarts = 0;
		const notices: string[] = [];
		const idle: Array<() => void> = [];
		const watcher = new HotReloadCoordinator({
			subsystems: [
				createBinaryHotReloadSubsystem({
					observe: () => reloadFacts(),
					restart: async () => {
						restarts++;
					},
				}),
			],
			isBusy: () => busy,
			onIdle: listener => {
				idle.push(listener);
				return () => {
					idle.splice(idle.indexOf(listener), 1);
				};
			},
			notify: (_level, message) => {
				notices.push(message);
			},
			pollIntervalMs: 3_600_000,
		});
		await watcher.start();
		await watcher.poll();
		expect(restarts).toBe(0);
		expect(notices).toEqual(["a newer omp is installed; restart deferred until the current turn ends"]);

		busy = false;
		for (const listener of idle) listener();
		await watcher.poll();
		watcher.stop();

		expect(restarts).toBe(1);
	});
});

describe("worker spawn", () => {
	it("restarts a compiled session onto the live binary and leaves workers on the running one", () => {
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
		vi.spyOn(utils, "isExecutable").mockReturnValue(true);

		expect(resolveRestartEntryCmd(newer)).toEqual([newer]);
		expect(resolveWorkerSpawnCmd("__omp_worker")).toEqual({ cmd: [process.execPath, "__omp_worker"] });
	});

	it("does not point a bun dev restart at the installed binary", () => {
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
		vi.spyOn(utils, "isExecutable").mockReturnValue(true);

		expect(resolveRestartEntryCmd(newer)[0]).toBe(process.execPath);
		expect(resolveRestartEntryCmd(newer)).not.toContain(newer);
	});
});

describe("remote target", () => {
	it("stays local unless OMP_REMOTE names a host", () => {
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "" })).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "0" })).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "false" })).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1", OMP_REMOTE_ACTIVE: "1" })).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1" }, "darwin")?.host).toBe(DEFAULT_OMP_REMOTE_HOST);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "true", OMP_REMOTE_HOST: "fleet.example" }, "darwin")?.host).toBe(
			"fleet.example",
		);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "auto" }, "darwin")?.host).toBe(DEFAULT_OMP_REMOTE_HOST);
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "box.example" })?.host).toBe("box.example");
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1" }, "linux")).toBeUndefined();
		expect(resolveOmpRemoteTarget({ OMP_REMOTE: "1", OMP_REMOTE_SSH_BIN: "ssh" }, "linux")?.host).toBe(
			DEFAULT_OMP_REMOTE_HOST,
		);
	});

	it("reads the remote newest install over a constant ssh and hops there on restart", () => {
		const host = "backend.ai.lan.zachandaj.com";
		const remoteInstall =
			"/home/me/.local/share/mise/installs/github-zachbornheimer-oh-my-pi/20261205090000-aaaaaaaa/omp";
		const argv = sshReadLatestArgv(host);
		expect(argv[0]).toBe("ssh");
		expect(argv.at(-1)).toBe(REMOTE_LATEST_OMP_COMMAND);
		expect(REMOTE_LATEST_OMP_COMMAND).toContain("mise/installs/github-zachbornheimer-oh-my-pi/*/omp");
		expect(REMOTE_OMP_EXEC).toContain("OMP_REMOTE_ACTIVE=1");
		expect(parseRemoteLatestOmp(0, `${remoteInstall}\n`)).toBe(remoteInstall);
		expect(parseRemoteLatestOmp(1, "")).toBeUndefined();
		expect(decideBinaryReload(reloadFacts({ launchTarget: remoteInstall }))).toBe("relaunch");
		const restart = remoteRestartArgv(host, ["--restore", "/tmp/session.jsonl"]);
		expect(restart[0]).toBe("ssh");
		expect(restart).not.toContain(process.execPath);
		expect(restart.at(-1)).toContain("OMP_REMOTE_ACTIVE=1");
		expect(restart.at(-1)).toContain(REMOTE_OMP_EXEC);
		expect(restart.at(-1)).toContain("'--restore'");
	});
});
