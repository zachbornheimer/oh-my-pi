/**
 * Where an idle omp session should read the current install from, and the argv
 * that reads or execs it. This module decides the host and builds the
 * instruction; it does not run ssh. The hot-reload owner executes.
 *
 * Same switch as `capability` `resolveRemoteTarget`: empty, `0`, `false`, or
 * `OMP_REMOTE_ACTIVE=1` stays here. `1`, `true`, and `auto` name
 * `OMP_REMOTE_HOST` or the fleet host. Any other value is the host.
 */

export const OMP_REMOTE_ENV = "OMP_REMOTE";
export const OMP_REMOTE_ACTIVE_ENV = "OMP_REMOTE_ACTIVE";
export const OMP_REMOTE_HOST_ENV = "OMP_REMOTE_HOST";
export const OMP_REMOTE_SSH_BIN_ENV = "OMP_REMOTE_SSH_BIN";
export const DEFAULT_OMP_REMOTE_HOST = "backend.ai.lan.zachandaj.com";

/** Constant ssh binary. Never a path taken from the environment. */
export const SSH_BIN = "ssh";

export const REMOTE_INSTALL_READ_TIMEOUT_MS = 3_000;
const REMOTE_READ_CONNECT_TIMEOUT_SECONDS = 3;
const REMOTE_RELAUNCH_CONNECT_TIMEOUT_SECONDS = 5;

/**
 * Newest executable install on the far side. Every installed version directory
 * is a candidate, not only the `build-latest`/`latest` aliases: `mise install`
 * and `mise use -g` create a version directory and repoint `global`, so alias
 * watching alone misses a build that mise installed.
 */
export const REMOTE_LATEST_OMP_COMMAND = `for f in ~/.local/share/mise/installs/github-zachbornheimer-oh-my-pi/*/omp; do [ -x "$f" ] && realpath "$f"; done 2>/dev/null | while IFS= read -r p; do d=\${p%/*}; n=\${d##*/}; printf '%s %s\\n' "\${n#build-}" "$p"; done | LC_ALL=C sort -r | head -1 | cut -d' ' -f2-`;

/** Fixed remote exec. The far side is already the fleet host, so it must not hop again. */
export const REMOTE_OMP_EXEC = `export OMP_REMOTE_ACTIVE=1; exec "$(${REMOTE_LATEST_OMP_COMMAND})"`;

const FLEET_ALIASES: Record<string, true> = { "1": true, true: true, auto: true };

export interface OmpRemoteTarget {
	host: string;
}

function remoteSetting(env: NodeJS.ProcessEnv): string {
	return (env[OMP_REMOTE_ENV] ?? "").trim();
}

function isFleetAlias(raw: string): boolean {
	return FLEET_ALIASES[raw.toLowerCase()] === true;
}

export function ompRemoteDisabled(env: NodeJS.ProcessEnv): boolean {
	const raw = remoteSetting(env);
	return raw === "" || raw === "0" || raw.toLowerCase() === "false" || env[OMP_REMOTE_ACTIVE_ENV] === "1";
}

/** A linux fleet session is already on the host it would relaunch onto. */
export function fleetHostAlreadyLocal(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
	return platform === "linux" && isFleetAlias(remoteSetting(env)) && env[OMP_REMOTE_SSH_BIN_ENV] === undefined;
}

export function resolveOmpRemoteTarget(
	env: NodeJS.ProcessEnv = Bun.env,
	platform: NodeJS.Platform = process.platform,
): OmpRemoteTarget | undefined {
	const host = ompRemoteHost(env, platform);
	return host === undefined ? undefined : { host };
}

export function ompRemoteHost(
	env: NodeJS.ProcessEnv = Bun.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (ompRemoteDisabled(env) || fleetHostAlreadyLocal(env, platform)) return undefined;
	const raw = remoteSetting(env);
	const host = isFleetAlias(raw) ? env[OMP_REMOTE_HOST_ENV]?.trim() || DEFAULT_OMP_REMOTE_HOST : raw;
	return host.length > 0 ? host : undefined;
}

function sshBatchArgv(destination: string, remoteCommand: string, connectTimeoutSeconds: number): string[] {
	return [SSH_BIN, "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSeconds}`, destination, remoteCommand];
}

/** Argv for reading the remote install. The executable is the literal `ssh`. */
export function sshReadLatestArgv(host: string): readonly string[] {
	return sshBatchArgv(host, REMOTE_LATEST_OMP_COMMAND, REMOTE_READ_CONNECT_TIMEOUT_SECONDS);
}

export function parseRemoteLatestOmp(exitCode: number, stdout: string): string | undefined {
	return absoluteRemoteInstallPath(exitCode, stdout);
}

/** An absolute install path, or nothing. Every other read result is no install. */
export function absoluteRemoteInstallPath(exitCode: number, stdout: string): string | undefined {
	if (exitCode !== 0) return undefined;
	const line = stdout.trim().split("\n").pop()?.trim();
	if (line === undefined || !line.startsWith("/")) return undefined;
	return line;
}


function shQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Relaunch argv that replaces this process with ssh. The far side execs its
 * newest install with `OMP_REMOTE_ACTIVE=1`, so it does not hop again.
 */
export function remoteRestartArgv(host: string, ompArgs: readonly string[]): string[] {
	return [...remoteRelaunchArgv(host, ompArgs)];
}

export function remoteRelaunchArgv(host: string, ompArgs: readonly string[]): readonly string[] {
	const quoted = ompArgs.map(shQuote).join(" ");
	const command = quoted.length > 0 ? `${REMOTE_OMP_EXEC} ${quoted}` : REMOTE_OMP_EXEC;
	return sshBatchArgv(host, command, REMOTE_RELAUNCH_CONNECT_TIMEOUT_SECONDS);
}
