import { describe, expect, it } from "bun:test";
import {
	CAPABILITY_RUN_COMMAND_TOOL_NAME,
	CAPABILITY_SERVER_NAME,
	CAPABILITY_WAIT_TOOL_NAME,
	MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME,
	MCP_CAPABILITY_WAIT_TOOL_NAME,
	isCapabilityJobTool,
	isCapabilityRunCommandToolName,
	isCapabilityWaitToolName,
	isWaitLikeToolName,
} from "../src/tools/capability-jobs";

describe("capability job tool names", () => {
	it("mints the registry names from the gateway's server and tool names", () => {
		expect(MCP_CAPABILITY_WAIT_TOOL_NAME).toBe(`mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_WAIT_TOOL_NAME}`);
		expect(MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME).toBe(
			`mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_RUN_COMMAND_TOOL_NAME}`,
		);
	});

	it("matches only the gateway's own server and tool pair", () => {
		expect(isCapabilityWaitToolName(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME)).toBe(true);
		expect(isCapabilityRunCommandToolName(CAPABILITY_SERVER_NAME, CAPABILITY_RUN_COMMAND_TOOL_NAME)).toBe(true);
		expect(isCapabilityWaitToolName("other", CAPABILITY_WAIT_TOOL_NAME)).toBe(false);
		expect(isCapabilityRunCommandToolName(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME)).toBe(false);
	});

	it("treats both gateway job tools as row-rendered and nothing else", () => {
		expect(isCapabilityJobTool(CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME)).toBe(true);
		expect(isCapabilityJobTool(CAPABILITY_SERVER_NAME, CAPABILITY_RUN_COMMAND_TOOL_NAME)).toBe(true);
		expect(isCapabilityJobTool(CAPABILITY_SERVER_NAME, "agentmux_capability_tool_call")).toBe(false);
		expect(isCapabilityJobTool("task", CAPABILITY_RUN_COMMAND_TOOL_NAME)).toBe(false);
	});

	it("treats the built-in wait and the gateway's minted wait as wait-like", () => {
		expect(isWaitLikeToolName("wait")).toBe(true);
		expect(isWaitLikeToolName(MCP_CAPABILITY_WAIT_TOOL_NAME)).toBe(true);
		expect(isWaitLikeToolName(MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME)).toBe(false);
		expect(isWaitLikeToolName("agentmux_capability_wait")).toBe(false);
	});
});
