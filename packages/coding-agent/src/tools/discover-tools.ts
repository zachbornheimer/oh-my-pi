import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";

import type { ToolSession } from "../sdk";

const discoverSchema = type({});

/**
 * One-call inventory of the tools this session can call right now: every
 * enabled top-level tool and every mounted `xd://` device, by name and
 * one-line summary. Replaces reading schema files to learn the vocabulary.
 */
export class DiscoverToolsTool implements AgentTool<typeof discoverSchema> {
	readonly name = "discover_tools";
	readonly approval = "read" as const;
	readonly label = "Discover Tools";
	readonly summary = "List every tool this session can call";
	readonly description =
		"List every callable tool in this session in one call: enabled top-level tools and mounted xd:// devices, each with its one-line summary. Call this instead of reading schema files when you need to know what tools exist.";
	readonly parameters = discoverSchema;
	readonly loadMode = "essential" as const;

	constructor(private readonly session: ToolSession) {}

	async execute(): Promise<AgentToolResult> {
		const registry = this.session.toolRegistry;
		if (!registry || registry.size === 0) {
			return { content: [{ type: "text", text: "No tools are registered in this session." }] };
		}
		const enabled = this.session.getEnabledToolNames?.();
		const names = enabled && enabled.length > 0 ? enabled : [...registry.keys()];
		const mounted = new Set(this.session.xdev?.mountedNames ?? []);
		const lines = names.flatMap(name => {
			const tool = registry.get(name);
			if (!tool) return [];
			const summary = tool.summary ?? firstLine(tool.description);
			const where = mounted.has(name) ? "xd://" : "top-level";
			return [`${name} [${where}] ${summary}`];
		});
		const text =
			lines.length > 0
				? `${lines.length} callable tools:\n${lines.join("\n")}`
				: "No callable tools are enabled in this session.";
		return { content: [{ type: "text", text }] };
	}
}

function firstLine(description: string | undefined): string {
	const line = description?.split("\n").find(candidate => candidate.trim().length > 0);
	return line ? line.trim().slice(0, 160) : "";
}
