/**
 * The capability gateway's job tools (`agentmux_capability_wait` and
 * `agentmux_capability_run_command`) and the names the transcript and the MCP
 * bridge match them by. The transcript card renderers for these tools lived
 * beside these predicates on the pre-relocation tui layout; the card port to the
 * relocated renderer is tracked separately, so this module holds only the names.
 */

/** Server name of the capability gateway. */
export const CAPABILITY_SERVER_NAME = "capability";
/** Gateway tool that blocks on background work. */
export const CAPABILITY_WAIT_TOOL_NAME = "agentmux_capability_wait";
/** Gateway tool that runs a shell command, foregrounded or backgrounded. */
export const CAPABILITY_RUN_COMMAND_TOOL_NAME = "agentmux_capability_run_command";

/**
 * Minted registry names of the gateway's job tools — `createMCPToolName` joins
 * the sanitized server and tool name with a single underscore. The transcript
 * only ever sees minted names, so they are declared beside the predicates that
 * match them; `isWaitLikeToolName` reuses the wait one.
 */
export const MCP_CAPABILITY_WAIT_TOOL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_WAIT_TOOL_NAME}`;
export const MCP_CAPABILITY_RUN_COMMAND_TOOL_NAME = `mcp__${CAPABILITY_SERVER_NAME}_${CAPABILITY_RUN_COMMAND_TOOL_NAME}`;

/** Whether the server/tool pair is the gateway's wait tool. */
export function isCapabilityWaitToolName(serverName: string, toolName: string): boolean {
	return serverName === CAPABILITY_SERVER_NAME && toolName === CAPABILITY_WAIT_TOOL_NAME;
}

/** Whether the server/tool pair is the gateway's command tool. */
export function isCapabilityRunCommandToolName(serverName: string, toolName: string): boolean {
	return serverName === CAPABILITY_SERVER_NAME && toolName === CAPABILITY_RUN_COMMAND_TOOL_NAME;
}

/** Whether the server/tool pair is either of the gateway's row-rendered job tools. */
export function isCapabilityJobTool(serverName: string, toolName: string): boolean {
	return isCapabilityWaitToolName(serverName, toolName) || isCapabilityRunCommandToolName(serverName, toolName);
}

/**
 * Wait-like tool names: the built-in `wait` and the gateway's minted wait.
 * Steering skips, benign-skip hiding and repeated all-running polls treat
 * both alike in the transcript.
 */
export function isWaitLikeToolName(name: string): boolean {
	return name === "wait" || name === MCP_CAPABILITY_WAIT_TOOL_NAME;
}
