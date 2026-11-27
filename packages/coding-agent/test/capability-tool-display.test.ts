import { describe, expect, it } from "bun:test";
import { CAPABILITY_SERVER_NAME, CAPABILITY_TOOL_CALL_TOOL_NAME } from "../src/discovery/capability-server";
import { toolText, type ToolTextInput } from "./helpers/tool-text";

interface ToolResultFrame {
	content: Array<{ type: string; text: string }>;
	details?: unknown;
	isError?: boolean;
}

/** The transcript card of a settled MCP call, ANSI stripped. */
function renderSettled(name: string, args: unknown, result: ToolResultFrame): string {
	const input: ToolTextInput = { name, args, result };
	return toolText(input);
}

function capabilityResult(mcpToolName: string, output: Record<string, unknown>): ToolResultFrame {
	return {
		content: [{ type: "text", text: JSON.stringify({ capability: mcpToolName, output }) }],
		details: { serverName: CAPABILITY_SERVER_NAME, mcpToolName },
	};
}

const READ_TOOL = "agentmux_capability_read";
const READ_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${READ_TOOL}`;
const TOOL_CALL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_TOOL_CALL_TOOL_NAME}`;

describe("capability gateway abbreviated display", () => {
	it("renders a capability read result as one line named `read`, without the server prefix, envelope, or expand hint", () => {
		const out = renderSettled(
			READ_NAME,
			{ path: "/tmp/notes.md" },
			capabilityResult(READ_TOOL, { content: "hello" }),
		);
		expect(out).toContain("read");
		expect(out).toContain('path="/tmp/notes.md"');
		expect(out).not.toContain(`${CAPABILITY_SERVER_NAME}/`);
		expect(out).not.toContain('"capability":');
		expect(out).not.toContain("Expand");
	});

	it("titles a tool_call row with the addressed tool, not the dispatcher", () => {
		const out = renderSettled(
			TOOL_CALL_NAME,
			{ address: "capability/edit_replace", args: { path: "/tmp/a.ts", old_string: "a", new_string: "b" } },
			capabilityResult(CAPABILITY_TOOL_CALL_TOOL_NAME, { status: "ok" }),
		);
		expect(out).toContain("edit_replace");
		expect(out).not.toContain(CAPABILITY_TOOL_CALL_TOOL_NAME);
		expect(out).not.toContain("Expand");
	});

	it("keeps the verbose card and its output for a capability error result", () => {
		const out = renderSettled(
			READ_NAME,
			{ path: "/tmp/missing.md" },
			{
				content: [{ type: "text", text: "no such file: /tmp/missing.md" }],
				details: { serverName: CAPABILITY_SERVER_NAME, mcpToolName: READ_TOOL, isError: true },
				isError: true,
			},
		);
		expect(out).toContain("no such file: /tmp/missing.md");
		expect(out).toContain(READ_TOOL);
	});

	it("keeps the verbose MCP card for a non-capability server", () => {
		const out = renderSettled(
			"mcp__weather_get_forecast",
			{ city: "Oslo" },
			{
				content: [{ type: "text", text: JSON.stringify({ weather: "rain", temp: 4 }) }],
				details: { serverName: "weather", mcpToolName: "get_forecast" },
			},
		);
		expect(out).toContain("weather/get_forecast");
		expect(out).toContain("Expand");
	});
});
