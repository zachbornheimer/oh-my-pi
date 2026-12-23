import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

function pathDescription(tool: ReadTool): string {
	const schema = tool.parameters.toJsonSchema() as { properties?: { path?: { description?: string } } };
	return schema.properties?.path?.description ?? "";
}

function sessionWith(schemes: ReadonlyArray<{ scheme: string; description: string }>): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
		extensionRunner: {
			getLoadedExtensions: () => [{ readSchemes: schemes }],
		} as ToolSession["extensionRunner"],
	};
}

describe("extension read schemes", () => {
	it("names a registered scheme on the description and the path field", () => {
		const tool = new ReadTool(
			sessionWith([{ scheme: "screenshot", description: "a screenshot on this machine or another" }]),
		);

		expect(tool.description).toContain("screenshot://");
		expect(tool.description).toContain("Try `read` first");
		expect(pathDescription(tool)).toContain("screenshot://");
	});

	it("leaves the path field unchanged when no extension registered a scheme", () => {
		const tool = new ReadTool(sessionWith([]));

		expect(tool.description).not.toContain("screenshot://");
		expect(pathDescription(tool)).toBe(
			"Local path, internal URI, or URL; selectors inline. Extension schemes are listed on the tool description.",
		);
	});
});
