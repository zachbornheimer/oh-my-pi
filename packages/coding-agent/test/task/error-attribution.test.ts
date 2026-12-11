import { describe, expect, it } from "bun:test";
import { attributeSubagentError } from "@oh-my-pi/pi-coding-agent/task/error-attribution";

describe("attributeSubagentError", () => {
	it.each([
		// Misrouted subagent failures name their transport, as trailing context.
		[
			"Connect error invalid_argument: Error",
			{ provider: "cursor", model: "cursor/default" },
			"Connect error invalid_argument: Error [cursor/cursor/default]",
		],
		[
			undefined,
			{ provider: "anthropic", model: "claude-sonnet-4-5" },
			"Subagent failed [anthropic/claude-sonnet-4-5]",
		],
		["   ", undefined, "Subagent failed"],
		// The provider's original text is preserved verbatim.
		["  first line\nsecond line  ", undefined, "  first line\nsecond line  "],
		["boom", undefined, "boom"],
		["boom", {}, "boom"],
		// No tag when the message already names the provider.
		[
			"Cursor stream ended before turnEnded",
			{ provider: "cursor", model: "gpt-5" },
			"Cursor stream ended before turnEnded",
		],
		["boom", { model: "gpt-5" }, "boom [gpt-5]"],
		["boom", { provider: "openai" }, "boom [openai]"],
	])("%p with %p → %p", (message, identity, expected) => {
		expect(attributeSubagentError(message, identity)).toBe(expected);
	});

	// ZYS-13858: the refusal is the reason, the route is context. A gateway
	// route is long enough that a leading tag consumed the whole receipt the
	// parent read, leaving `[gw/…] Requ…` and hiding the refusal.
	it("keeps the refusal inside a receipt clipped to the route prefix's length", () => {
		const attributed = attributeSubagentError("Request was aborted", {
			provider: "gw",
			model: "openrouter/deepseek/deepseek-v4.1-flash",
		});
		const clipped = attributed.slice(0, 50);
		expect(clipped).toContain("Request was aborted");
		expect(attributed).toBe("Request was aborted [gw/openrouter/deepseek/deepseek-v4.1-flash]");
	});
});
