import { describe, expect, it } from "bun:test";
import { type McpDetails, mcpPresenter, mcpResultTitle } from "../../../src/ui/tools/mcp";
import { toolText } from "../../helpers/tool-text";

const ROUTE = "capability/run_command";

describe("MCP result title", () => {
	it("names the refused route with an Auto-blocked marker for a hook-blocked call", () => {
		const details: McpDetails = {
			serverName: "capability",
			mcpToolName: "run_command",
			isError: true,
			blocked: true,
			blockReason: "off-topic",
		};
		expect(mcpResultTitle(details)).toBe(`${ROUTE} — Auto-blocked`);

		const out = toolText({
			name: "mcp__capability_run_command",
			args: { command: "echo hi" },
			result: { content: [{ type: "text", text: "Scope guard: off-topic" }], details, isError: true },
		});
		expect(out).toContain(`${ROUTE} — Auto-blocked`);
		expect(out).not.toContain("undefined");
	});

	it("falls back to MCP when details carry no route instead of rendering undefined/undefined", () => {
		const out = toolText({
			name: "mcp__orphan_tool",
			args: {},
			result: { content: [{ type: "text", text: "blocked" }], details: {} as McpDetails, isError: true },
		});
		expect(out).toContain("MCP");
		expect(out).not.toContain("undefined");
	});

	it("marks a blocked call without route identity as Auto-blocked by hook", () => {
		expect(mcpResultTitle({ blocked: true })).toBe("Auto-blocked by hook");
		expect(mcpResultTitle(undefined)).toBe("MCP");
	});

	it("uses the presenter label as the route when the result carries no route of its own", () => {
		const presenter = mcpPresenter(ROUTE);
		const view = presenter.result?.(
			{ content: [{ type: "text", text: "blocked" }], isError: true },
			{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
			{ command: "echo hi" },
		);
		expect(view?.head?.title).toBe("MCP");
	});
});
