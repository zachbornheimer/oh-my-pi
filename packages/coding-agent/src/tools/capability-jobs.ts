/** Capability job identities shared by execution and transcript policy. */
export { CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME } from "../discovery/capability-server";
import { CAPABILITY_SERVER_NAME, CAPABILITY_WAIT_TOOL_NAME } from "../discovery/capability-server";

export const CAPABILITY_RUN_COMMAND_TOOL_NAME = "agentmux_capability_run_command";
export const MCP_CAPABILITY_WAIT_TOOL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_WAIT_TOOL_NAME}`;
export const MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_RUN_COMMAND_TOOL_NAME}`;

export function isCapabilityWaitToolName(serverName: string, toolName: string): boolean {
	return serverName === CAPABILITY_SERVER_NAME && toolName === CAPABILITY_WAIT_TOOL_NAME;
}

export function isCapabilityRunCommandToolName(serverName: string, toolName: string): boolean {
	return serverName === CAPABILITY_SERVER_NAME && toolName === CAPABILITY_RUN_COMMAND_TOOL_NAME;
}

export function isCapabilityJobTool(serverName: string, toolName: string): boolean {
	return isCapabilityWaitToolName(serverName, toolName) || isCapabilityRunCommandToolName(serverName, toolName);
}

/** Native and gateway waits share steering-skip and repeated-poll behavior. */
export function isWaitLikeToolName(name: string): boolean {
	return name === "wait" || name === MCP_CAPABILITY_WAIT_TOOL_NAME;
}
