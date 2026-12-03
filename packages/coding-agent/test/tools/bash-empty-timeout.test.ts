import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool, EMPTY_TIMEOUT_NOTICE } from "@oh-my-pi/pi-coding-agent/tools/bash";

function sessionFor(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.direnv": "off",
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(entry => entry.type === "text")?.text ?? "";
}

describe("bash deadline kill with no captured output", () => {
	it.skipIf(process.platform === "win32")(
		"explains that a buffering pipe reader died with the pipeline",
		async () => {
			const tool = new BashTool(sessionFor(process.cwd()));
			const result = await tool.execute("empty-timeout", {
				command: "echo hello | (sleep 30; tail -1)",
				timeout: 1,
			});
			const text = textOf(result);

			expect(result.details?.timedOut).toBe(true);
			expect(text).toContain("timed out");
			expect(text).toContain(EMPTY_TIMEOUT_NOTICE);
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"adds no notice when the command printed before the deadline",
		async () => {
			const tool = new BashTool(sessionFor(process.cwd()));
			const result = await tool.execute("partial-timeout", { command: "echo partial-bytes; sleep 30", timeout: 1 });
			const text = textOf(result);

			expect(result.details?.timedOut).toBe(true);
			expect(text).toContain("partial-bytes");
			expect(text).not.toContain(EMPTY_TIMEOUT_NOTICE);
		},
		30_000,
	);
});
