import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { resolveRestartEntryCmd, resolveWorkerSpawnCmd } from "../../src/subprocess/worker-client";
import {
	createBinaryHotReloadSubsystem,
	decideBinaryReload,
	newestMiseOmp,
	whichLaunchTarget,
	type BinaryReloadFacts,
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

const running = "/installs/build-old/omp";
const newer = "/installs/build-new/omp";

function reloadFacts(overrides: Partial<BinaryReloadFacts> = {}): BinaryReloadFacts {
	return { runningPath: running, launchTarget: newer, ...overrides };
}

afterEach(() => {
	vi.restoreAllMocks();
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
	it("picks the newest executable alias and ignores missing ones", () => {
		const home = "/Users/me";
		const older = "/Users/me/.local/share/mise/installs/github-zachbornheimer-oh-my-pi/build-old/omp";
		const newer = "/Users/me/.local/share/mise/installs/github-zachbornheimer-oh-my-pi/build-new/omp";
		const seen: string[] = [];
		const target = newestMiseOmp(
			home,
			filePath => {
				seen.push(filePath);
				return seen.length === 1 ? older : newer;
			},
			() => true,
			filePath => (filePath === newer ? 2 : 1),
		);
		expect(target).toBe(newer);
		expect(seen).toHaveLength(2);
		expect(
			newestMiseOmp(
				home,
				() => {
					throw new Error("missing");
				},
				() => true,
			),
		).toBeUndefined();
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
		expect(notices).toEqual(["a newer omp is on PATH; restart deferred until the current turn ends"]);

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

	it("reads the remote build-latest over a constant ssh and hops there on restart", () => {
		const host = "backend.ai.lan.zachandaj.com";
		const remoteInstall = "/home/me/.local/share/mise/installs/github-zachbornheimer-oh-my-pi/build-new/omp";
		const argv = sshReadLatestArgv(host);
		expect(argv[0]).toBe("ssh");
		expect(argv.at(-1)).toBe(REMOTE_LATEST_OMP_COMMAND);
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
