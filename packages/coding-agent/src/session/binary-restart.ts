import { execReplace } from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { buildResumeArgv } from "../utils/program-resume";
import type { AgentSession } from "./agent-session";
import { remoteRestartArgv, resolveOmpRemoteTarget } from "./omp-remote-target";
import { readBinaryReloadFacts, decideBinaryReload } from "./binary-hot-reload";

/** Replacement print hosts exit with the completed run's status, without replaying inputs or output. */
export const PRINT_RESTART_EXIT_CODE_ENV = "OMP_PRINT_RESTART_EXIT_CODE";

/** Consume the one-shot print completion handoff before loading a new session. */
export function takePrintRestartExitCode(env: NodeJS.ProcessEnv): number | undefined {
	const value = env[PRINT_RESTART_EXIT_CODE_ENV];
	delete env[PRINT_RESTART_EXIT_CODE_ENV];
	if (value === undefined || !/^(0|[1-9]\d{0,2})$/.test(value)) return undefined;
	const code = Number(value);
	return code <= 255 ? code : undefined;
}

/** Persist the same session before replacing the owned compiled host. Never replay positional inputs. */
export async function restartSessionBinary(session: AgentSession, completedPrintExitCode?: number): Promise<void> {
	await session.waitForIdle();
	// Reobserve after the idle wait: an install can be withdrawn while a turn settles.
	const facts = await readBinaryReloadFacts();
	if (decideBinaryReload(facts) !== "relaunch") return;
	if (!session.isDisposed) {
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
	}
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile || !session.sessionManager.isSessionOnDisk()) {
		throw new Error("Cannot restart an unpersisted session without losing its identity");
	}
	const resumeArgs = buildResumeArgv(sessionFile, { baseCmd: [] });
	// --restore continues an interrupted interactive turn; headless hosts reopen idle with --resume.
	resumeArgs[resumeArgs.lastIndexOf("--restore")] = "--resume";
	const remote = resolveOmpRemoteTarget(Bun.env);
	const cmd = remote ? remoteRestartArgv(remote.host, resumeArgs) : [facts.launchPath!, ...resumeArgs];
	if (session.isStreaming || session.isSessionTransitioning) return;
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	if (completedPrintExitCode !== undefined) env[PRINT_RESTART_EXIT_CODE_ENV] = String(completedPrintExitCode);
	if (remote && completedPrintExitCode !== undefined) {
		cmd[cmd.length - 1] = `export ${PRINT_RESTART_EXIT_CODE_ENV}=${completedPrintExitCode}; ${cmd.at(-1)}`;
	}
	await session.dispose();
	await postmortem.cleanup();
	await postmortem.drainStdout();
	if (process.platform !== "win32") {
		execReplace(cmd[0], cmd, env, []);
	} else {
		const child = Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit", env });
		await postmortem.quit(await child.exited);
	}
}
