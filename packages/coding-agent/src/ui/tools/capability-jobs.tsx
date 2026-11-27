/** @jsxImportSource @oh-my-pi/pi-tui */
/** Compact capability job outcomes, falling back to the MCP card for unknown envelopes. */
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { CAPABILITY_RUN_COMMAND_TOOL_NAME, CAPABILITY_WAIT_TOOL_NAME } from "../../tools/capability-jobs";
import { buildBackgroundJobRow } from "../transcript/messages/async-cards";
import { type StatusRow, StatusBlock } from "../transcript/messages/notices";
import type { ToolResult, ToolView, ToolViewState } from "./contract";
import type { McpDetails } from "./mcp";
import { capabilityRunCommandPresenter } from "./run-command";

function capabilityOutput(result: ToolResult): Record<string, unknown> | undefined {
	const text = result.content.filter(block => block.type === "text").map(block => block.text ?? "").filter(Boolean).join("\n\n").trim();
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) && isRecord(parsed.output) ? parsed.output : undefined;
	} catch { return undefined; }
}

function endedInFailure(state: unknown, exitCode: number | undefined): boolean {
	return (exitCode !== undefined && exitCode !== 0) || (typeof state === "string" && state !== "exited" && state !== "completed");
}

function waitRow(output: Record<string, unknown>): StatusRow | undefined {
	if (output.status === "nothing_to_wait_for") return {
		parts: [{ text: "· Nothing to wait for", color: "muted" }],
		native: { tone: "info", message: [{ t: "Nothing to wait for", s: "dim" }] },
	};
	if (output.status === "timed_out") {
		const elapsed = typeof output.elapsed_ms === "number" ? formatDuration(output.elapsed_ms) : undefined;
		const message = `Wait timed out${elapsed ? ` (${elapsed})` : ""} — the work is still running`;
		return { parts: [{ text: `· ${message}`, color: "muted" }], native: { tone: "info", message: [{ t: message, s: "dim" }] } };
	}
	if (output.status !== "settled") return undefined;
	const completion = isRecord(output.completion) ? output.completion : undefined;
	const about = completion && isRecord(completion.about) ? completion.about : undefined;
	const job = isRecord(output.job) ? output.job : about;
	if (job) {
		const id = job === about ? job.id : job.job_id;
		if (typeof id !== "string" || !id) return undefined;
		const exitCode = typeof job.exit_code === "number" ? job.exit_code : undefined;
		return buildBackgroundJobRow({
			jobId: id, exitCode,
			type: typeof job.type === "string" && job.type ? job.type : undefined,
			failed: endedInFailure(job.state, exitCode),
		});
	}
	const task = output.task;
	return isRecord(task) && typeof task.id === "string" && task.id && typeof task.title === "string" && task.title
		? buildBackgroundJobRow({ type: "task", jobId: task.title }) : undefined;
}

function dispatchRow(output: Record<string, unknown>, args: Record<string, unknown>): StatusRow | undefined {
	if (!args.background || typeof output.jobId !== "string" || !output.jobId) return undefined;
	const line = typeof args.command === "string" ? replaceTabs(args.command).trim().replace(/\s+/g, " ") : "";
	const command = line.length > 56 ? `${line.slice(0, 55)}…` : line;
	return {
		parts: [
			{ text: `${currentTheme().symbols.symbol("status.done")} Backgrounded as job`, color: "success" },
			{ text: output.jobId, color: "accent" },
			command ? { text: `— ${command}`, color: "dim" } : undefined,
		],
		native: { tone: "success", icon: "job", message: [
			{ t: "Backgrounded as job " }, { t: output.jobId, s: "accent" },
			...(command ? [{ t: ` — ${command}`, s: "dim" }] : []),
		] },
	};
}

export function capabilityJobResult(name: string, result: ToolResult<McpDetails>, args: Record<string, unknown>, state: ToolViewState): ToolView | undefined {
	if (name === CAPABILITY_RUN_COMMAND_TOOL_NAME && args.background !== true) {
		const shell = capabilityRunCommandPresenter.result?.(result, state, args);
		if (shell) return shell;
	}
	const output = capabilityOutput(result);
	if (!output) return undefined;
	const row = name === CAPABILITY_WAIT_TOOL_NAME ? waitRow(output)
		: name === CAPABILITY_RUN_COMMAND_TOOL_NAME ? dispatchRow(output, args) : undefined;
	return row ? { label: row.native.message, body: <StatusBlock rows={[row]} />, inline: true, tone: row.native.tone } : undefined;
}
