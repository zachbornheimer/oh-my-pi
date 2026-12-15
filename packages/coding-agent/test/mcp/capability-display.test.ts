import { describe, expect, it } from "bun:test";
import {
	CAPABILITY_SERVER_NAME,
	CAPABILITY_WAIT_TOOL_NAME,
	capabilityToolCallDisplay,
	capabilityToolDisplayName,
	isCapabilityTool,
	isCapabilityWaitTool,
	isInterruptibleCapabilityWaitCall,
} from "@oh-my-pi/pi-coding-agent/discovery/capability-server";
import { capabilityDisplay, capabilityResultDisplay, MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";

/** Only `name` is read while constructing an MCPTool; calls are never made here. */
function makeTool(serverName: string, toolName: string): MCPTool {
	const connection = { name: serverName };
	const definition = { name: toolName, description: "d", inputSchema: { type: "object" } };
	return new MCPTool(connection as never, definition as never);
}

describe("capability-server naming", () => {
	it("strips exactly one agentmux_capability_ repeat from a display name", () => {
		expect(capabilityToolDisplayName("agentmux_capability_read")).toBe("read");
		expect(capabilityToolDisplayName("agentmux_capability_agentmux_capability_x")).toBe("agentmux_capability_x");
		expect(capabilityToolDisplayName("plain")).toBe("plain");
	});

	it("titles a dispatched tool_call with the tool its address names and that tool's args", () => {
		expect(capabilityToolCallDisplay({ address: "omp/fetch", args: { url: "u" } })).toEqual({
			label: "fetch",
			args: { url: "u" },
		});
		expect(capabilityToolCallDisplay({ address: "fetch", timeout: 5 })).toEqual({
			label: "fetch",
			args: { timeout: 5 },
		});
		expect(capabilityToolCallDisplay({ address: "" })).toBeUndefined();
		expect(capabilityToolCallDisplay({ args: {} })).toBeUndefined();
		expect(capabilityToolCallDisplay(null)).toBeUndefined();
	});

	it("treats only the blocking default/status wait as interruptible", () => {
		expect(isInterruptibleCapabilityWaitCall({})).toBe(true);
		expect(isInterruptibleCapabilityWaitCall(undefined)).toBe(true);
		expect(isInterruptibleCapabilityWaitCall({ action: "wait" })).toBe(true);
		expect(isInterruptibleCapabilityWaitCall({ action: "status" })).toBe(true);
		expect(isInterruptibleCapabilityWaitCall({ action: "cancel" })).toBe(false);
		expect(isInterruptibleCapabilityWaitCall({ action: "arm" })).toBe(false);
	});

	it("addresses only the capability server and its wait tool", () => {
		expect(isCapabilityTool(CAPABILITY_SERVER_NAME)).toBe(true);
		expect(isCapabilityTool("other")).toBe(false);
		expect(isCapabilityWaitTool(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME)).toBe(true);
		expect(isCapabilityWaitTool(CAPABILITY_SERVER_NAME, "read")).toBe(false);
		expect(isCapabilityWaitTool("other", CAPABILITY_WAIT_TOOL_NAME)).toBe(false);
	});
});

describe("MCPTool capability display", () => {
	it("labels a capability tool with its abbreviated name", () => {
		expect(makeTool(CAPABILITY_SERVER_NAME, "agentmux_capability_read").label).toBe("read");
	});

	it("keeps the server/tool row for the gateway's job tools", () => {
		expect(makeTool(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME).label).toBe(
			`${CAPABILITY_SERVER_NAME}/${CAPABILITY_WAIT_TOOL_NAME}`,
		);
	});

	it("leaves every other MCP tool's label unchanged", () => {
		expect(makeTool("github", "search").label).toBe("github/search");
	});

	it("keeps the capability wait top-level and interruptible while it blocks", () => {
		const wait = makeTool(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME);
		expect(wait.loadMode).toBe("essential");
		expect(wait.interruptible({})).toBe(true);
		expect(wait.interruptible({ action: "status" })).toBe(true);
		expect(wait.interruptible({ action: "cancel" })).toBe(false);

		const read = makeTool(CAPABILITY_SERVER_NAME, "agentmux_capability_read");
		expect(read.loadMode).toBeUndefined();
		expect(read.interruptible({})).toBe(false);
	});

	it("abbreviates call display for successful capability results only", () => {
		const details = { serverName: CAPABILITY_SERVER_NAME, mcpToolName: "agentmux_capability_read" };
		expect(capabilityDisplay(CAPABILITY_SERVER_NAME, "agentmux_capability_read", { path: "x" })).toEqual({
			label: "read",
			args: { path: "x" },
		});
		expect(
			capabilityDisplay(CAPABILITY_SERVER_NAME, "tool_call", { address: "omp/fetch", args: { url: "u" } }),
		).toEqual({
			label: "fetch",
			args: { url: "u" },
		});
		expect(capabilityDisplay(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME, {})).toBeUndefined();
		expect(capabilityDisplay("github", "search", {})).toBeUndefined();
		expect(capabilityResultDisplay({ isError: false }, details, { path: "x" })?.label).toBe("read");
		expect(capabilityResultDisplay({ isError: true }, details, { path: "x" })).toBeUndefined();
	});
});
