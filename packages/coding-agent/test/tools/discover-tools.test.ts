import { describe, expect, test } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";

import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { DiscoverToolsTool } from "@oh-my-pi/pi-coding-agent/tools/discover-tools";

function tool(name: string, summary: string): AgentTool {
	return {
		name,
		summary,
		description: `${summary}\nlonger text`,
		parameters: {},
		execute: async () => ({ content: [] }),
	} as unknown as AgentTool;
}

function session(registry: Map<string, AgentTool>, active: string[], mounted: string[] = []): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		toolRegistry: registry,
		isToolActive: (name: string) => active.includes(name),
		xdev: { mountedNames: new Set(mounted) },
	} as unknown as ToolSession;
}

async function textOf(tool: DiscoverToolsTool): Promise<string> {
	const result = await tool.execute("call-1", {});
	return result.content.map(part => ("text" in part ? part.text : "")).join("");
}

describe("discover_tools", () => {
	test("lists every callable tool, naming where each lives", async () => {
		const registry = new Map<string, AgentTool>([
			["read", tool("read", "Read files")],
			["bash", tool("bash", "Run shell commands")],
			["github", tool("github", "Query GitHub")],
		]);
		const text = await textOf(new DiscoverToolsTool(session(registry, ["read", "bash"], ["github"])));
		expect(text).toContain("3 callable tools:");
		expect(text).toContain("read [top-level] Read files");
		expect(text).toContain("github [device xd://] Query GitHub");
		expect(text).not.toContain("longer text");
		// Sorted by name so a caller can diff two runs.
		expect(text.indexOf("bash [")).toBeLessThan(text.indexOf("github ["));
	});

	test("omits a registered tool that is neither active nor mounted", async () => {
		const registry = new Map<string, AgentTool>([
			["read", tool("read", "Read files")],
			["debug", tool("debug", "Debug a process")],
		]);
		const text = await textOf(new DiscoverToolsTool(session(registry, ["read"])));
		expect(text).toContain("1 callable tool:");
		expect(text).toContain("read [top-level]");
		expect(text).not.toContain("debug");
	});

	test("reports an empty session instead of inventing tools", async () => {
		expect(await textOf(new DiscoverToolsTool(session(new Map(), [])))).toBe(
			"No callable tools are enabled in this session.",
		);
	});
});
