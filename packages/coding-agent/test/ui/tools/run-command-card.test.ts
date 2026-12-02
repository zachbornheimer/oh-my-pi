import { describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { capabilityRunCommandOutput, capabilityRunCommandRenderer } from "../../../src/tools/run-command";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

/** The server and tool the gateway's shell answers under. */
const shellTool = { serverName: "capability", mcpToolName: "agentmux_capability_run_command" };

/**
 * A call the gateway answered live: `agentmux_capability_run_command { command: "echo card-fixture" }`.
 * `jobId`, `log` and `exitCode` sit inside `output`, beside the `status`/`exit_code`/`body` contract, and
 * the whole envelope is what the harness stored as the MCP result's structured content and as its text.
 * `capability-jobs.ts` decides which gateway results reach this card; the card's own behaviour is here.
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
	usage: { calls: [], steps: [], totals: { wall_ms: 24 } },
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

const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));

/** The card's rendered rows for one call, drawn through the transcript's own tool block. */
function rendered(args: Record<string, unknown>, payload: unknown): string {
	const call = new ToolCall({ id: "run-command", name: "run_command", presenter: capabilityRunCommandRenderer, args });
	call.setExecutionStarted();
	call.updateResult(resultOf(payload, true) as never, true);
	return plainToolRows(call, env)
		.map(row => row.trimEnd())
		.join("\n");
}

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
		const drawn = rendered({ command: "echo card-fixture", purpose: "smoke the card" }, envelope);
		expect(drawn).toContain("echo card-fixture");
		expect(drawn).toContain("card-fixture");
		expect(drawn).not.toContain("exit_code");
		expect(drawn).not.toContain("capability");
	});
	it("shows a promoted job as a running job with no body", () => {
		const running = {
			capability: "run_command",
			output: { status: "ok", exit_code: 0, jobId: "job-7", log: "/tmp/job-7.log" },
		};
		expect(capabilityRunCommandOutput(resultOf(running, true))?.jobId).toBe("job-7");
		expect(capabilityRunCommandOutput(resultOf(running, true))?.body).toBeUndefined();
		expect(rendered({ command: "sleep 30" }, running)).toContain("job-7");
	});
	it("draws the reason a denied call never ran", () => {
		const denied = {
			capability: "run_command",
			output: { status: "denied", exit_code: 1, reason: "pass command, until, or jobId" },
		};
		expect(rendered({ command: "" }, denied)).toContain("pass command, until, or jobId");
	});
	it("leaves a result that is not the gateway's envelope to the caller's own view", () => {
		expect(capabilityRunCommandOutput(resultOf("plain text", false))).toBeUndefined();
		expect(capabilityRunCommandOutput(resultOf({ output: { status: "ok" } }, true))).toBeUndefined();
		expect(
			capabilityRunCommandRenderer.result?.(
				{ content: [{ type: "text", text: "plain text" }], details: shellTool as never, isError: false },
				{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
				{},
			),
		).toBeUndefined();
	});
});
