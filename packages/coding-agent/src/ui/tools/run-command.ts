/** The gateway's shell envelope presented by the same semantic run view as native bash. */
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { capabilityRunCommandOutput } from "../../tools/run-command";
import { shellPresenter, type BashDetails } from "./bash";
import type { McpDetails } from "./mcp";
import type { ToolPresenter } from "./contract";

function stringArg(args: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = args?.[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

const shell = shellPresenter<Record<string, unknown>>({
	title: () => "Run",
	command: args => stringArg(args, "command"),
	cwd: args => stringArg(args, "cwd"),
	header: false,
});

function withIntent(args: Record<string, unknown> | undefined): Record<string, unknown> {
	const purpose = stringArg(args, "purpose");
	return purpose !== undefined && args?.[INTENT_FIELD] === undefined
		? { ...args, [INTENT_FIELD]: purpose }
		: (args ?? {});
}

export const capabilityRunCommandPresenter: ToolPresenter<Record<string, unknown>, McpDetails> = {
	merge: true,
	inline: true,
	streamsBody: true,
	call(args, state) {
		return shell.call?.(withIntent(args), state);
	},
	result(result, state, args) {
		const output = capabilityRunCommandOutput(result);
		if (output === undefined) return undefined;
		const details: BashDetails = {
			...(output.exit_code !== undefined ? { exitCode: output.exit_code } : {}),
			...(output.status === "timeout" ? { timedOut: true } : {}),
			...(output.jobId !== undefined && output.body === undefined
				? { async: { state: "running" as const, jobId: output.jobId } }
				: {}),
		};
		return shell.result?.({
			content: [{ type: "text", text: output.body ?? output.reason ?? "" }],
			details,
			isError: result.isError,
		}, state, withIntent(args));
	},
};
