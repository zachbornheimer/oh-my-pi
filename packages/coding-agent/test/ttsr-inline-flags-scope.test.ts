import { describe, expect, it } from "bun:test";
import { compileRuleCondition } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";

it.each([
	["(?i)pre.existing", "Pre-existing", true],
	["pre.existing", "PRE-EXISTING", false],
	["foo(?:bar)", "foobar", true],
])("handles leading flags without treating ordinary regex groups as flags: %s", (pattern, text, matches) => {
	expect(compileRuleCondition(pattern).test(text)).toBe(matches);
});

it.each([
	[String.raw`(?=[\s\S]*foo(?:bar|baz))`, "prefix foobar"],
	[String.raw`(?=[\s\S]*foo\(bar\))(?=[\s\S]*[()])`, "foo(bar)"],
	[String.raw`(?=[\s\S]*^heading$)`, "before\nheading\nafter"],
	[
		String.raw`(?=[\s\S]*"op"\s*:\s*"wait")(?=[\s\S]*\b(?:[Cc][Ii]|[Pp]ipeline(?:s)?|[Pp]olic(?:y|ies)|[Pp][Rr]\s+[Cc]heck(?:s)?)\b)`,
		'prefix { "op": "wait", "reason": "CI pending" }',
	],
])("pins whole-buffer conditions to index zero without changing their meaning (#12261): %s", (pattern, text) => {
	const regex = compileRuleCondition(`(?m)${pattern}`);
	expect(regex.sticky).toBe(true);
	expect(regex.test(text)).toBe(true);
	regex.lastIndex = 0;
	expect(regex.test("unrelated")).toBe(false);
});

it.each([
	[String.raw`(?=[\s\S]*foo)bar`, "prefix bar foo"],
	[String.raw`(?=[\s\S]*?(a|b))(?=[\s\S]*\1c)`, "a x bc"],
])("does not pin consuming conditions or lazy captures to index zero: %s", (pattern, text) => {
	const regex = compileRuleCondition(pattern);
	expect(regex.sticky).toBe(false);
	expect(regex.test(text)).toBe(true);
});

it("recovers the reporter's malformed scope and runs the rule in both streams (#4796)", () => {
	const file = "fix-failures-now.md";
	const content = `---
name: fix-failures-now
description: prohibits pre-existing classification.
condition: "(?i)(pre.existing|also fails on master|check.*master.*first)"
scope: "text","thinking"
---
body`;
	const rule = buildRuleFromMarkdown(file, content, file, createSourceMeta("test", file, "project"));
	const manager = new TtsrManager();
	expect(manager.addRule(rule)).toBe(true);
	expect(manager.checkSnapshot("Pre-existing mismatch", { source: "thinking" })).toEqual([rule]);
	expect(manager.checkSnapshot("Everything also fails on master anyway", { source: "text" })).toEqual([rule]);
});

describe("TTSR scope-based interrupt defaults", () => {
	it.each([
		["text", undefined, "text", undefined, "never"],
		["thinking", undefined, "thinking", undefined, "never"],
		["tool:bash", undefined, "tool", "bash", "always"],
		["text", "always", "text", undefined, "always"],
	] as const)("resolves scope %s with override %s", (scope, override, source, toolName, expected) => {
		const filePath = "delivery.md";
		const content = [
			"---",
			'condition: "FORBIDDEN"',
			`scope: ${scope}`,
			...(override ? [`interruptMode: ${override}`] : []),
			"---",
			"Test reminder",
		].join("\n");
		const rule = buildRuleFromMarkdown(filePath, content, filePath, createSourceMeta("test", filePath, "project"));
		const manager = new TtsrManager();
		expect(manager.addRule(rule)).toBe(true);
		const matches = manager.checkSnapshot("FORBIDDEN", { source, toolName });
		expect(matches.map(match => ({ name: match.name, interruptMode: match.interruptMode }))).toEqual([
			{ name: "delivery", interruptMode: expected },
		]);
	});

	it("re-resolves live tool defaults without turning a prior match into a declared override", () => {
		const settings = new TtsrManager().getSettings();
		const manager = new TtsrManager(() => settings);
		const filePath = "live-delivery.md";
		const rule = buildRuleFromMarkdown(
			filePath,
			"---\ncondition: FORBIDDEN\nscope: tool:bash\n---\nReminder",
			filePath,
			createSourceMeta("test", filePath, "project"),
		);
		manager.addRule(rule);
		const context = { source: "tool" as const, toolName: "bash" };
		expect(manager.checkSnapshot("FORBIDDEN", context).map(match => match.interruptMode)).toEqual(["always"]);
		settings.interruptMode = "never";
		expect(manager.checkSnapshot("FORBIDDEN", context).map(match => match.interruptMode)).toEqual(["never"]);
		expect(rule.interruptMode).toBeUndefined();
	});
});
