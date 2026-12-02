import { describe, expect, it } from "bun:test";
import { mcpResultTitle } from "../../../src/ui/tools/mcp";

describe("MCP result title", () => {
	it("names the refused route with an Auto-blocked marker for a hook-blocked call", () => {
		expect(mcpResultTitle({ serverName: "capability", mcpToolName: "run_command", blocked: true })).toBe(
			"capability/run_command — Auto-blocked",
		);
	});
	it("names the plain route", () => {
		expect(mcpResultTitle({ serverName: "github", mcpToolName: "search" })).toBe("github/search");
	});
	it("falls back to MCP when details carry no route instead of rendering undefined/undefined", () => {
		expect(mcpResultTitle({ blocked: true })).toBe("Auto-blocked by hook");
		expect(mcpResultTitle(undefined)).toBe("MCP");
	});
});
