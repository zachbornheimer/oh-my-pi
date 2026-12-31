/**
 * Process composition root: hand the parsed launch to the root launch owner.
 * Phase bodies live beside this entry; callers keep importing from here.
 */
import type { Args } from "./cli/args";
import { runLaunchCommand, type RunRootCommandDependencies } from "./root-launch";

export * from "./root-launch";
export type { RunRootCommandDependencies };

/** Process entry: run the selected launch mode to completion or throw to the host. */
export async function runRootCommand(
	parsedArgs: Args,
	rawArgs: readonly string[],
	deps: RunRootCommandDependencies = {},
): Promise<void> {
	await runLaunchCommand(parsedArgs, [...rawArgs], deps);
}
