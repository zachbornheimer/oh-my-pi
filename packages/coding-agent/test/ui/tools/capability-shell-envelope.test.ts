import { describe, expect, it } from "bun:test";
import { capabilityRunCommandOutput } from "../../../src/tools/run-command";
import { CAPABILITY_RUN_COMMAND_TOOL_NAME, CAPABILITY_SERVER_NAME } from "../../../src/tools/capability-jobs";
import { capabilityRunCommandPresenter } from "../../../src/ui/tools/run-command";
import { toolText } from "../../helpers/tool-text";

/** The server and tool the gateway's shell answers under. */
const shellTool = { serverName: CAPABILITY_SERVER_NAME, mcpToolName: CAPABILITY_RUN_COMMAND_TOOL_NAME };
const TOOL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_RUN_COMMAND_TOOL_NAME}`;

/**
 * A call the gateway answered live. `jobId`, `log` and `exitCode` sit inside `output`, beside the
 * `status`/`exit_code`/`body` contract, and the whole envelope is what the harness stored as the MCP
 * result's structured content and as its text.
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
		content: [{ type: "text" as const, text: JSON.stringify(payload) }],
		details: { ...shellTool, structuredContent: structured ? (payload as Record<string, unknown>) : undefined },
		isError: false,
	};
}

const settled = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

describe("the gateway shell's card", () => {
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

	it("draws the command and its output instead of the envelope's keys", () => {
		const rendered = toolText({
			name: TOOL_NAME,
			args: { command: "echo card-fixture", purpose: "smoke the card" },
			result: resultOf(envelope, true),
		});
		expect(rendered).toContain("echo card-fixture");
		expect(rendered).toContain("card-fixture");
		expect(rendered).not.toContain("exit_code");
		expect(rendered).not.toContain(CAPABILITY_SERVER_NAME);
	});

	it("shows a promoted job as a running job with no body", () => {
		const running = {
			capability: "run_command",
			output: { status: "ok", exit_code: 0, jobId: "job-7", log: "/tmp/job-7.log" },
		};
		const output = capabilityRunCommandOutput(resultOf(running, true));
		expect(output?.jobId).toBe("job-7");
		expect(output?.body).toBeUndefined();
		const rendered = toolText({
			name: TOOL_NAME,
			args: { command: "sleep 30" },
			result: resultOf(running, true),
		});
		expect(rendered).toContain("job-7");
	});

	it("draws the reason a denied call never ran", () => {
		const denied = {
			capability: "run_command",
			output: { status: "denied", exit_code: 1, reason: "pass command, until, or jobId" },
		};
		const view = capabilityRunCommandPresenter.result?.(resultOf(denied, true), settled, { command: "" });
		expect(view).toBeDefined();
		const rendered = toolText({
			name: TOOL_NAME,
			args: { command: "true" },
			result: resultOf(denied, true),
		});
		expect(rendered).toContain("pass command, until, or jobId");
	});

	it("leaves a result that is not the gateway's envelope to the caller's own view", () => {
		expect(capabilityRunCommandOutput(resultOf("plain text", false))).toBeUndefined();
		expect(capabilityRunCommandOutput(resultOf({ output: { status: "ok" } }, true))).toBeUndefined();
		expect(
			capabilityRunCommandPresenter.result?.(
				{ content: [{ type: "text", text: "plain text" }], details: shellTool, isError: false },
				settled,
				{},
			),
		).toBeUndefined();
	});
});
