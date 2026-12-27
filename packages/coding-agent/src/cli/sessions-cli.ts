/**
 * `omp sessions`: pick sessions (this folder or every project) and open each one in its own tab of the
 * multiplexer omp runs inside (herdr, Tern, tmux, zellij, screen, or one from `sessions.multiplexers`).
 */
import * as process from "node:process";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "chalk";
import { Settings } from "../config/settings";
import type { SessionInfo } from "../session/session-listing";
import { SessionManager } from "../session/session-manager";
import { resolveSessionStorage } from "../session/session-storage-env";
import { sessionLabel } from "../modes/view-model/overlays/session-selector";
import { loadSessionsPicker } from "./session-picker-loader";
import {
	availableMultiplexers,
	chooseMultiplexer,
	openSessions,
	resumeCommandLine,
	type SessionLaunchInput,
} from "./session-multiplexers";
import { cfgSessionsMultiplexer, cfgSessionsMultiplexers } from "./sessions-settings";

export interface SessionsCommandArgs {
	flags: {
		all: boolean;
		json: boolean;
		list: boolean;
		multiplexer?: string;
		dir?: string;
	};
}

/** The omp command a tab runs: this same program, so a dev checkout resumes with itself. */
function ompArgv(): string[] {
	const [exe, entry] = process.argv;
	const script = entry && !entry.startsWith("-") && !/(^|\/)omp$/.test(exe ?? "") ? [entry] : [];
	return [exe ?? "omp", ...script];
}

function toLaunchInput(session: SessionInfo): SessionLaunchInput {
	return { id: session.id, cwd: session.cwd, title: sessionLabel(session) };
}

export async function runSessionsCommand(cmd: SessionsCommandArgs): Promise<void> {
	const { flags } = cmd;
	const cwd = flags.dir ?? getProjectDir();
	const settings = await Settings.init({ cwd });
	const storage = await resolveSessionStorage();

	if (flags.list || flags.json) {
		const sessions = flags.all
			? (await SessionManager.listAllForPicker(storage)).sessions
			: (await SessionManager.listForPicker(cwd, undefined, storage)).sessions;
		const rows = sessions.map(session => ({
			id: session.id,
			title: sessionLabel(session),
			cwd: session.cwd,
			modified: session.modified.toISOString(),
			path: session.path,
		}));
		if (flags.json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
		else if (rows.length === 0) process.stdout.write("No sessions found\n");
		else for (const row of rows) process.stdout.write(`${row.id}\t${row.modified}\t${row.cwd}\t${row.title}\n`);
		return;
	}

	const multiplexers = availableMultiplexers(cfgSessionsMultiplexers.get(settings));
	const multiplexer = chooseMultiplexer(
		multiplexers,
		process.env,
		flags.multiplexer ?? cfgSessionsMultiplexer.get(settings),
	);

	const folder = await SessionManager.listForPicker(cwd, undefined, storage);
	const pick = await loadSessionsPicker();
	const picked = await pick(folder.sessions, {
		completeSessions: folder.complete,
		initialScope: flags.all ? "all" : "folder",
		title: "Open Sessions",
	});
	if (picked.length === 0) {
		process.stderr.write("No session selected\n");
		return;
	}

	const sessions = picked.map(toLaunchInput);
	const argv = ompArgv();
	if (!multiplexer) {
		// No multiplexer to open tabs in: print the commands instead of guessing a terminal.
		process.stderr.write(
			`${chalk.yellow("Not running inside a known multiplexer")} (${multiplexers.map(item => item.name).join(", ")}). ` +
				"Run these, or pass --multiplexer / set sessions.multiplexer:\n",
		);
		for (const session of sessions) process.stdout.write(`${resumeCommandLine(session, argv)}\n`);
		return;
	}
	const { opened, failed } = await openSessions(multiplexer, sessions, argv);
	if (opened.length > 0) {
		process.stdout.write(
			`Opened ${opened.length} session${opened.length === 1 ? "" : "s"} in ${multiplexer.name}: ${opened.map(item => item.title).join(", ")}\n`,
		);
	}
	for (const { session, error } of failed) {
		process.stderr.write(`${chalk.red("Failed")} ${session.title} (${session.id}): ${error}\n`);
	}
	if (failed.length > 0) process.exitCode = 1;
}
