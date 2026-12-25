/**
 * Pick sessions and resume each in its own multiplexer tab.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { sessionsHelp as commandHelp } from "../cli/command-help";
import { runSessionsCommand } from "../cli/sessions-cli";

export default class Sessions extends Command {
	static description = commandHelp.description;

	static flags = {
		all: Flags.boolean({ char: "a", description: "Start with every project's sessions, not just this folder's" }),
		list: Flags.boolean({ char: "l", description: "Print the sessions (id, modified, folder, title) instead of picking" }),
		json: Flags.boolean({ char: "j", description: "Print the sessions as JSON instead of picking" }),
		multiplexer: Flags.string({
			char: "m",
			description:
				"Open in this multiplexer (herdr, tern, tmux, zellij, screen, or a name from sessions.multiplexers) instead of the one omp runs inside",
		}),
		dir: Flags.string({ description: "Target another project directory instead of the current one" }),
	};

	static examples = [
		"omp sessions",
		"omp sessions --all",
		"omp sessions --multiplexer tmux",
		"omp sessions --list --all",
	];

	async run(): Promise<void> {
		const { flags } = await this.parse(Sessions);
		await runSessionsCommand({
			flags: {
				all: flags.all ?? false,
				json: flags.json ?? false,
				list: flags.list ?? false,
				multiplexer: flags.multiplexer,
				dir: flags.dir,
			},
		});
	}
}
