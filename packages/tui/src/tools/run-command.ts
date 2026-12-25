/**
 * The result envelope of the capability gateway's shell tool, `run_command`.
 *
 * The tool runs on omp's own shell contract (args `command`/`purpose`/`cwd`, result
 * `status`/`exit_code`/`body`) but is reached over MCP, so the harness stores its result as a gateway
 * envelope: `{ capability: "run_command", output: { … } }`. This module lifts the command's own result out
 * of that envelope so a view can draw the command and its output instead of the envelope's keys.
 *
 * The shell card that consumed this (built on `createShellRenderer`) lived on the pre-relocation tui layout;
 * porting it to the relocated renderer is tracked separately.
 */

/** One command's own result, lifted out of the gateway's envelope. */
export interface CapabilityRunCommandOutput {
	status?: string;
	exit_code?: number;
	/** Absent on a call that was promoted while its command was still running. */
	body?: string;
	/** Why the call never ran a command (`denied`, `error`). */
	reason?: string;
	jobId?: string;
}

function textOf(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(source: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "number") return value;
	}
	return undefined;
}

/**
 * The gateway's result envelope: the capability's own `output`, and the call's usage beside it. Anything
 * else — a payload that merely ends in `run_command` — is not one.
 */
function envelopeOf(value: unknown): CapabilityRunCommandOutput | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const envelope = value as Record<string, unknown>;
	if (envelope.capability !== "run_command") return undefined;
	const output = envelope.output;
	if (typeof output !== "object" || output === null) return undefined;
	const fields = output as Record<string, unknown>;
	return {
		status: textOf(fields.status),
		exit_code: numberField(fields, "exit_code", "exitCode"),
		// `""` is a command that printed nothing; only an absent `body` marks a promoted call.
		body: typeof fields.body === "string" ? fields.body : undefined,
		reason: textOf(fields.reason),
		jobId: textOf(fields.jobId),
	};
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * The command's own result inside an MCP result: the server's structured payload when it sent one, else
 * the JSON envelope the gateway renders as the model-facing text. Undefined when the result is not a
 * gateway envelope, which leaves the caller free to draw its own view.
 */
export function capabilityRunCommandOutput(result: {
	content?: Array<{ type: string; text?: string }>;
	details?: { structuredContent?: unknown };
}): CapabilityRunCommandOutput | undefined {
	const structured = envelopeOf(result.details?.structuredContent);
	if (structured !== undefined) return structured;
	const text = result.content?.find(part => part.type === "text")?.text;
	return text === undefined ? undefined : envelopeOf(parseJson(text));
}
