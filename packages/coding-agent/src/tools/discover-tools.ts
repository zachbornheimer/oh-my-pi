import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";

import type { OutputMeta } from "@oh-my-pi/pi-tui/tools/output-meta";
import discoverToolsDescription from "../prompts/tools/discover-tools.md" with { type: "text" };
import type { Tool, ToolSession } from "./index";
import { toolResult } from "./tool-result";

const discoverToolsSchema = type({});

export interface DiscoverToolsDetails {
	/** Number of callable tools the call reported. */
	count: number;
	meta?: OutputMeta;
}

/**
 * One-call inventory of the tools this session can call: every enabled
 * top-level tool and every tool presented as an `xd://` device, by name and
 * one-line summary. Replaces reading schema files to learn the vocabulary.
 */
export class DiscoverToolsTool implements AgentTool<typeof discoverToolsSchema, DiscoverToolsDetails> {
	readonly name = "discover_tools";
	readonly approval = "read" as const;
	readonly label = "Discover Tools";
	readonly summary = "List every tool this session can call";
	readonly description: string;
	readonly parameters = discoverToolsSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(discoverToolsDescription);
	}

	static createIf(session: ToolSession): DiscoverToolsTool {
		return new DiscoverToolsTool(session);
	}

	async execute(
		_toolCallId: string,
		_params: Record<string, never>,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<DiscoverToolsDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<DiscoverToolsDetails>> {
		const lines = listCallableTools(this.session);
		const text =
			lines.length > 0
				? `${lines.length} callable tool${lines.length === 1 ? "" : "s"}:\n${lines.join("\n")}`
				: "No callable tools are enabled in this session.";
		return toolResult<DiscoverToolsDetails>({ count: lines.length }).text(text).done();
	}
}

/** One sorted line per callable tool, naming where it lives and what it does. */
function listCallableTools(session: ToolSession): string[] {
	const registry = session.toolRegistry;
	if (!registry || registry.size === 0) return [];
	const mounted = session.xdev?.mountedNames;
	const isActive = session.isToolActive;
	const rows: Array<{ name: string; line: string }> = [];
	for (const tool of registry.values()) {
		const device = mounted?.has(tool.name) === true;
		if (!device && isActive && !isActive(tool.name)) continue;
		const where = device ? "device xd://" : "top-level";
		rows.push({ name: tool.name, line: `${tool.name} [${where}] ${summarize(tool)}` });
	}
	rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return rows.map(row => row.line);
}

/** The tool's own one-line summary, or the first line of its description. */
function summarize(tool: Tool): string {
	if (tool.summary) return tool.summary;
	const line = tool.description?.split("\n").find(candidate => candidate.trim().length > 0);
	return line ? line.trim().slice(0, 160) : "";
}
