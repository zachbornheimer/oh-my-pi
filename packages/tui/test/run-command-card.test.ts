import { describe, expect, it } from "bun:test";
import { capabilityRunCommandOutput } from "@oh-my-pi/pi-tui/tools/run-command";

/** The server and tool the gateway's shell answers under. */
const shellTool = { serverName: "capability", mcpToolName: "agentmux_capability_run_command" };

/**
 * A call the gateway answered live: `agentmux_capability_run_command { command: "echo card-fixture" }`.
 * `jobId`, `log` and `exitCode` sit inside `output`, beside the `status`/`exit_code`/`body` contract, and
 * the whole envelope is what the harness stored as the MCP result's structured content and as its text.
 */
const envelope = {
	capability: "run_command",
	output: {
		status: "ok",
		exit_code: 0,
		body: "card-fixture\n",
		jobId: "e5ff2ad0-430d-46ef-9966-485eda1a0157",
		log: "/tmp/capability-bash-A5yxXe/output.log",
		exitCode: 0,
	},
	usage: {
		calls: [],
		steps: [],
		totals: { wall_ms: 24, input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: 0 },
	},
	runIds: [],
	cached: false,
};

/** A result carrying `payload` as the server's structured content, or only as the model-facing text. */
function resultOf(payload: unknown, structured: boolean) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: { ...shellTool, structuredContent: structured ? (payload as Record<string, unknown>) : undefined },
		isError: false,
	};
}

describe("the gateway shell's result envelope", () => {
	it("lifts the command's result out of the envelope, from structured content or from the text", () => {
		const expected = {
			status: "ok",
			exit_code: 0,
			body: "card-fixture\n",
			reason: undefined,
			jobId: "e5ff2ad0-430d-46ef-9966-485eda1a0157",
		};
		expect(capabilityRunCommandOutput(resultOf(envelope, true))).toEqual(expected);
		expect(capabilityRunCommandOutput(resultOf(envelope, false))).toEqual(expected);
	});

	it("marks a promoted call by its missing body", () => {
		const running = { capability: "run_command", output: { status: "running", jobId: "job-1" } };
		const output = capabilityRunCommandOutput(resultOf(running, true));
		expect(output?.body).toBeUndefined();
		expect(output?.jobId).toBe("job-1");
	});

	it("reports a payload that is not the gateway's envelope as undefined", () => {
		expect(capabilityRunCommandOutput(resultOf("plain text", false))).toBeUndefined();
		expect(capabilityRunCommandOutput(resultOf({ output: { status: "ok" } }, true))).toBeUndefined();
	});
});
