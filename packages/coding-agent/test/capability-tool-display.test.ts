import { beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	CAPABILITY_TOOL_CALL_TOOL_NAME,
	capabilityToolCallDisplay,
	capabilityToolDisplayName,
	isCapabilityTool,
} from "../src/discovery/capability-server";
import { MCPTool } from "../src/mcp/tool-bridge";
import { isCapabilityJobTool } from "../src/tools/capability-jobs";
import { printRows } from "../src/ui/print-rows";
import { initTheme } from "../src/ui/theme/service";
import type { ToolPresenter } from "../src/ui/tools/contract";
import { mcpPresenter } from "../src/ui/tools/mcp";
import { ToolBlock, ToolCall, type ToolCallResult } from "../src/ui/transcript/tool-block";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	initTheme();
}, 15_000);

interface ToolResultFrame {
	content: Array<{ type: string; text: string }>;
	details?: unknown;
	isError?: boolean;
}

/** The capability gateway's abbreviated display facts, mirroring the MCP bridge. */
function capabilityDisplay(
	tool: MCPTool,
	args: Record<string, unknown>,
	result: ToolResultFrame,
): { label: string; args: Record<string, unknown> } | undefined {
	if (result.isError === true) return undefined;
	if (!isCapabilityTool(tool.mcpServerName) || isCapabilityJobTool(tool.mcpServerName, tool.mcpToolName)) {
		return undefined;
	}
	const dispatched = tool.mcpToolName === CAPABILITY_TOOL_CALL_TOOL_NAME ? capabilityToolCallDisplay(args) : undefined;
	return { label: dispatched?.label ?? capabilityToolDisplayName(tool.mcpToolName), args: dispatched?.args ?? args };
}

/** The abbreviated display rendered in place of the verbose MCP card. */
function abbreviatedPresenter(display: { label: string; args: Record<string, unknown> }): ToolPresenter {
	const base = mcpPresenter(display.label, {});
	return {
		merge: true,
		inline: true,
		call: (_args, state) => base.call?.(display.args, state),
		result: (_result, state) => base.call?.(display.args, state),
	};
}

/** Render a settled tool call exactly as the transcript would (ANSI path). */
function renderSettled(tool: MCPTool, name: string, args: Record<string, unknown>, result: ToolResultFrame): string {
	const display = capabilityDisplay(tool, args, result);
	const call = new ToolCall({
		id: "call-1",
		name,
		label: display?.label ?? tool.label,
		args: display?.args ?? args,
		presenter: display ? abbreviatedPresenter(display) : mcpPresenter(tool.label, {}),
	});
	call.setArgsComplete();
	call.updateResult(result as ToolCallResult, false);
	call.setExpanded(true);
	return Bun.stripANSI(printRows(() => ToolBlock({ call }), 120).join("\n"));
}

function capabilityTool(serverToolName: string): MCPTool {
	return new MCPTool(
		{ name: "capability", config: {} } as never,
		{
			name: serverToolName,
			inputSchema: { type: "object" },
		} as never,
	);
}

function otherServerTool(serverName: string, serverToolName: string): MCPTool {
	return new MCPTool(
		{ name: serverName, config: {} } as never,
		{
			name: serverToolName,
			inputSchema: { type: "object" },
		} as never,
	);
}

function capabilityResult(mcpToolName: string, output: Record<string, unknown>): ToolResultFrame {
	return {
		content: [{ type: "text", text: JSON.stringify({ capability: mcpToolName, output }) }],
		details: { serverName: "capability", mcpToolName },
	};
}

const READ_NAME = "mcp__capability_agentmux_capability_read";
const TOOL_CALL_NAME = "mcp__capability_tool_call";

describe("capability gateway abbreviated display", () => {
	it("renders a capability read result as one line named `read`, without the server prefix, envelope, or expand hint", () => {
		for (const tool of [capabilityTool("agentmux_capability_read")]) {
			const out = renderSettled(
				tool,
				READ_NAME,
				{ path: "/tmp/notes.md" },
				capabilityResult("agentmux_capability_read", { content: "hello" }),
			);
			expect(out).toContain("read");
			expect(out).toContain('path="/tmp/notes.md"');
			expect(out).not.toContain("capability/");
			expect(out).not.toContain('"capability":');
			expect(out).not.toContain("Expand");
		}
	});

	it("titles a tool_call row with the addressed tool and shows its args, not the dispatcher", () => {
		const out = renderSettled(
			capabilityTool("tool_call"),
			TOOL_CALL_NAME,
			{ address: "capability/edit_replace", args: { path: "/tmp/a.ts", old_string: "a", new_string: "b" } },
			capabilityResult("tool_call", { status: "ok" }),
		);
		expect(out).toContain("edit_replace");
		expect(out).toContain('path="/tmp/a.ts"');
		expect(out).not.toContain("tool_call");
		expect(out).not.toContain("address=");
		expect(out).not.toContain("Expand");
	});

	it("keeps the verbose card and its output for a capability error result", () => {
		const out = renderSettled(
			capabilityTool("agentmux_capability_read"),
			READ_NAME,
			{ path: "/tmp/missing.md" },
			{
				content: [{ type: "text", text: "no such file: /tmp/missing.md" }],
				details: { serverName: "capability", mcpToolName: "agentmux_capability_read", isError: true },
				isError: true,
			},
		);
		expect(out).toContain("no such file: /tmp/missing.md");
		expect(out).toContain("agentmux_capability_read");
	});

	it("keeps the verbose MCP card for a non-capability server", () => {
		const out = renderSettled(
			otherServerTool("weather", "get_forecast"),
			"mcp__weather_get_forecast",
			{ city: "Oslo" },
			{
				content: [{ type: "text", text: JSON.stringify({ weather: "rain", temp: 4 }) }],
				details: { serverName: "weather", mcpToolName: "get_forecast" },
			},
		);
		expect(out).toContain("weather/get_forecast");
		expect(out).toContain("Oslo");
	});
});
