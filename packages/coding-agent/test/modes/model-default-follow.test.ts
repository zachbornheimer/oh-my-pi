import { describe, expect, it } from "bun:test";
import { defaultModelFollowAction } from "../../src/modes/model-default-follow";

describe("defaultModelFollowAction", () => {
	it("switches when the session still runs the previous default", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "anthropic/claude-sonnet",
				nextDefault: "anthropic/claude-opus",
			}),
		).toBe("switch");
	});

	it("tracks without switching when the default is unchanged", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "anthropic/claude-sonnet",
				nextDefault: "anthropic/claude-sonnet",
			}),
		).toBe("track");
	});

	it("ignores a change when the user picked a different model", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "openai/gpt-6",
				nextDefault: "anthropic/claude-opus",
			}),
		).toBe("ignore");
	});

	it("switches when retry fallback replaced the previous default", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "xai-oauth/grok-4.7",
				nextDefault: "anthropic/claude-opus",
				fallbackFrom: "anthropic/claude-sonnet",
			}),
		).toBe("switch");
	});

	it("ignores a change when fallback replaced a model the user picked", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "xai-oauth/grok-4.7",
				nextDefault: "anthropic/claude-opus",
				fallbackFrom: "openai/gpt-6",
			}),
		).toBe("ignore");
	});

	it("only tracks the first observed default", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: undefined,
				current: "anthropic/claude-sonnet",
				nextDefault: "anthropic/claude-opus",
			}),
		).toBe("ignore");
	});

	it("tracks when the new default does not resolve", () => {
		expect(
			defaultModelFollowAction({
				previousDefault: "anthropic/claude-sonnet",
				current: "anthropic/claude-sonnet",
				nextDefault: undefined,
			}),
		).toBe("track");
	});
});
