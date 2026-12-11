import { describe, expect, test } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";

import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { DiscoverToolsTool } from "@oh-my-pi/pi-coding-agent/tools/discover-tools";

function tool(name: string, summary: string): AgentTool {
	return { name, summary, description: `${summary}\nlonger`, parameters: {}, execute: async () => ({ content: [] }) };
}

function session(registry: Map<string, AgentTool>, enabled: string[], mounted: string[] = []): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		toolRegistry: registry,
		getEnabledToolNames: () => enabled,
		xdev: { tools: registry, mountedNames: new Set(mounted), builtInNames: new Set(), isActive: () => true },
	} as unknown as ToolSession;
}

describe("discover_tools", () => {
	test("lists every enabled tool, marking mounted devices, in one call", async () => {
		const registry = new Map<string, AgentTool>([
			["read", tool("read", "Read files")],
			["bash", tool("bash", "Run shell commands")],
			["github", tool("github", "Query GitHub")],
		]);
		const result = await new DiscoverToolsTool(session(registry, ["read", "bash", "github"], ["github"])).execute();
		const text = result.content.map(part => ("text" in part ? part.text : "")).join("");
		expect(text).toContain("3 callable tools:");
		expect(text).toContain("read [top-level] Read files");
		expect(text).toContain("github [xd://] Query GitHub");
		expect(text).not.toContain("longer");
	});

	test("reports an empty registry instead of inventing tools", async () => {
		const result = await new DiscoverToolsTool(session(new Map(), [])).execute();
		expect(result.content.map(part => ("text" in part ? part.text : "")).join("")).toBe(
			"No tools are registered in this session.",
		);
	});
});
