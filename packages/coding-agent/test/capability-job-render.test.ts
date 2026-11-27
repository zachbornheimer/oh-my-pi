import { describe, expect, it } from "bun:test";
import { toolText, type ToolTextInput } from "./helpers/tool-text";
import {
	CAPABILITY_RUN_COMMAND_TOOL_NAME,
	CAPABILITY_SERVER_NAME,
	CAPABILITY_WAIT_TOOL_NAME,
	MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME,
	MCP_CAPABILITY_WAIT_TOOL_NAME,
} from "../src/tools/capability-jobs";

interface ToolResultFrame {
	content: Array<{ type: string; text: string }>;
	details?: unknown;
	isError?: boolean;
}

/** The transcript card of a settled capability-gateway call, ANSI stripped. */
function renderSettled(name: string, args: unknown, result: ToolResultFrame): string {
	const input: ToolTextInput = { name, args, result };
	return toolText(input);
}

function waitResult(output: Record<string, unknown>): ToolResultFrame {
	return {
		content: [{ type: "text", text: JSON.stringify({ capability: "wait", output }) }],
		details: { serverName: CAPABILITY_SERVER_NAME, mcpToolName: CAPABILITY_WAIT_TOOL_NAME },
	};
}

function shellResult(output: Record<string, unknown>): ToolResultFrame {
	return {
		content: [{ type: "text", text: JSON.stringify({ capability: "run_command", output }) }],
		details: { serverName: CAPABILITY_SERVER_NAME, mcpToolName: CAPABILITY_RUN_COMMAND_TOOL_NAME },
	};
}

describe("capability gateway background-job rows", () => {
	it("renders a settled wait on a job as one background-job row, not the MCP card", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{ job_id: "job-123" },
			waitResult({ status: "settled", job: { job_id: "job-123", state: "exited", exit_code: 0 }, elapsed_ms: 80 }),
		);
		expect(out).toContain("Background job completed");
		expect(out).toContain("job");
		expect(out).toContain("job-123");
		expect(out).toContain("exit 0");
		expect(out).not.toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_WAIT_TOOL_NAME}`);
		expect(out).not.toContain("Expand");
		expect(out).not.toContain("Args");
	});

	it("renders a failed job with the failed row variant", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{ job_id: "job-f" },
			waitResult({ status: "settled", job: { job_id: "job-f", state: "exited", exit_code: 1 } }),
		);
		expect(out).toContain("Background job failed");
		expect(out).toContain("job-f");
		expect(out).toContain("exit 1");
		expect(out).not.toContain("Background job completed");
		expect(out).not.toContain("Expand");
	});

	it("renders a settled wait on a queued completion as one row without subject or body", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{},
			waitResult({
				status: "settled",
				completion: {
					id: "c-1",
					kind: "completion",
					channel: "completions",
					from: "job:job-9",
					subject: "wt switch exited 0",
					body: "/tmp/log",
					about: { type: "job", id: "job-9", exit_code: 0, state: "exited" },
					more_pending: 4,
				},
				elapsed_ms: 80,
			}),
		);
		expect(out).toContain("Background job completed");
		expect(out).toContain("job-9");
		expect(out).toContain("exit 0");
		expect(out).not.toContain("wt switch exited 0");
		expect(out).not.toContain("more_pending");
		expect(out).not.toContain("Expand");
	});

	it("renders a settled wait on a task as one row with the task title", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{},
			waitResult({ status: "settled", task: { id: "t-1", title: "Refactor renderers" } }),
		);
		expect(out).toContain("Background job completed");
		expect(out).toContain("task");
		expect(out).toContain("Refactor renderers");
		expect(out).not.toContain("Expand");
	});

	it("renders a timed-out wait as one muted row while the work still runs", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{ timeout_seconds: 290 },
			waitResult({ status: "timed_out", elapsed_ms: 290000 }),
		);
		expect(out).toContain("Wait timed out");
		expect(out).toContain("the work is still running");
		expect(out).not.toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_WAIT_TOOL_NAME}`);
		expect(out).not.toContain("Expand");
	});

	it("renders nothing-to-wait-for as one muted row", () => {
		const out = renderSettled(MCP_CAPABILITY_WAIT_TOOL_NAME, {}, waitResult({ status: "nothing_to_wait_for" }));
		expect(out).toContain("Nothing to wait for");
		expect(out).not.toContain("Expand");
	});

	it("keeps the MCP card for structured wait winners the row does not cover", () => {
		const out = renderSettled(
			MCP_CAPABILITY_WAIT_TOOL_NAME,
			{},
			waitResult({ status: "settled", wait: { wait_id: "w-1", state: "fired" } }),
		);
		expect(out).toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_WAIT_TOOL_NAME}`);
		expect(out).toContain("Expand");
	});

	it("renders a backgrounded shell dispatch as one row with the job id and command preview", () => {
		const out = renderSettled(
			MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME,
			{ command: "wt step commit", purpose: "checkpoint", session: "main", background: true },
			shellResult({ status: "ok", exit_code: 0, body: "dispatched", jobId: "job-abc" }),
		);
		expect(out).toContain("Backgrounded as job");
		expect(out).toContain("job-abc");
		expect(out).toContain("wt step commit");
		expect(out).not.toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_RUN_COMMAND_TOOL_NAME}`);
		expect(out).not.toContain("Expand");
		expect(out).not.toContain("Args");
	});

	it("renders a foreground shell call as the shell card with its output, not the MCP card", () => {
		const out = renderSettled(
			MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME,
			{ command: "echo hello", purpose: "smoke the card" },
			shellResult({ status: "ok", exit_code: 0, body: "hello\n" }),
		);
		expect(out).toContain("echo hello");
		expect(out).toContain("hello");
		expect(out).not.toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_RUN_COMMAND_TOOL_NAME}`);
		expect(out).not.toContain("exit_code");
	});

	it("renders a foreground shell call promoted mid-flight as a running job", () => {
		const out = renderSettled(
			MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME,
			{ command: "sleep 30" },
			shellResult({ status: "ok", exit_code: 0, jobId: "job-7", log: "/tmp/job-7.log" }),
		);
		expect(out).toContain("sleep 30");
		expect(out).toContain("job-7");
		expect(out).not.toContain("exit_code");
	});

	it("keeps the MCP card for a malformed capability payload", () => {
		const out = renderSettled(MCP_CAPABILITY_WAIT_TOOL_NAME, {}, {
			content: [{ type: "text", text: "not json at all" }],
			details: { serverName: CAPABILITY_SERVER_NAME, mcpToolName: CAPABILITY_WAIT_TOOL_NAME },
		});
		expect(out).toContain(`${CAPABILITY_SERVER_NAME}/${CAPABILITY_WAIT_TOOL_NAME}`);
	});
});
