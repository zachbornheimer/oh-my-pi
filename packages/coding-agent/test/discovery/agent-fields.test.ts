import { describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools";

const parse = (fields: Record<string, unknown>) => parseAgentFields({ name: "agent", description: "desc", ...fields });

describe("parseAgentFields", () => {
	test.each(["main", " Main ", "sub", " Sub "])("rejects the reserved agent name %p", name => {
		expect(parseAgentFields({ name, description: "desc" })).toBeNull();
	});

<<<<<<< HEAD
	test.each<[string, Record<string, unknown>, unknown]>([
		["blocking", { blocking: true }, true],
		["blocking", { blocking: "false" }, false],
		["blocking", { blocking: "sometimes" }, undefined],
		["thinkingLevel", { thinking: "medium" }, Effort.Medium],
		["thinkingLevel", { thinking: "minimal", thinkingLevel: Effort.High }, Effort.High],
		["thinkingLevel", { thinkingLevel: "auto" }, AUTO_THINKING],
		["thinkingLevel", { thinkingLevel: "turbo" }, undefined],
		["tools", {}, undefined],
		["tools", { tools: null }, undefined],
		["tools", { tools: [] }, []],
		// Malformed declarations become an empty built-in allowlist, never the defaults.
		["tools", { tools: "" }, []],
		["tools", { tools: 42 }, []],
		["tools", { tools: [1, 2] }, []],
		["tools", { tools: [1, "Read", true, "Search"] }, ["read", "find"]],
		["tools", { tools: ["Find", "Glob", "Search", "Grep"] }, ["find"]],
		// `mcp`: absent/`*`/`true` inherit every server; `none`/`false`/`[]` none; malformed grants none, never all.
		["mcp", {}, undefined],
		["mcp", { mcp: "*" }, undefined],
		["mcp", { mcp: true }, undefined],
		["mcp", { mcp: "none" }, []],
		["mcp", { mcp: false }, []],
		["mcp", { mcp: [] }, []],
		["mcp", { mcp: null }, []],
		["mcp", { mcp: 42 }, []],
		["mcp", { mcp: "jira, github" }, ["jira", "github"]],
		["mcp", { mcp: [" jira ", 1, "github"] }, ["jira", "github"]],
		["autoloadSkills", { autoloadSkills: ["skill-a", "skill-b"] }, ["skill-a", "skill-b"]],
		["autoloadSkills", { autoloadSkills: "skill-a, skill-b" }, ["skill-a", "skill-b"]],
		["autoloadSkills", { autoloadSkills: [] }, undefined],
		["autoloadSkills", {}, undefined],
		// Only an absent or null `skills` inherits every parent skill; any other declaration is an allowlist.
		["skills", {}, undefined],
		["skills", { skills: null }, undefined],
		["skills", { skills: [] }, []],
		["skills", { skills: "" }, []],
		["skills", { skills: 42 }, []],
		["skills", { skills: [" review-* ", 1, "lint"] }, ["review-*", "lint"]],
		["skills", { skills: "review-*, lint" }, ["review-*", "lint"]],
		["readSummarize", { readSummarize: false }, false],
		["readSummarize", { readSummarize: true }, true],
		["readSummarize", { readSummarize: "false" }, false],
		["readSummarize", { readSummarize: "nope" }, undefined],
		["readSummarize", {}, undefined],
		["memory", { memory: false }, false],
		["memory", { memory: "false" }, false],
		["memory", {}, undefined],
		["prewalk", { prewalk: true }, true],
		["prewalk", { prewalk: "false" }, false],
		["prewalk", { prewalk: " @smol " }, "@smol"],
		["prewalk", { prewalk: "openai/gpt-5-mini" }, "openai/gpt-5-mini"],
		["prewalk", { prewalk: "  " }, undefined],
		["prewalk", {}, undefined],
		["advisor", { advisor: false }, false],
		["advisor", { advisor: "true" }, true],
		["advisor", { advisor: " moonshot/k3 " }, "moonshot/k3"],
		["advisor", { advisor: "@smol:high" }, "@smol:high"],
		["advisor", { advisor: "  " }, undefined],
		["advisor", {}, undefined],
	])("%s from %j → %j", (key, fields, expected) => {
		const parsed = parse(fields);
		if (!parsed) throw new Error("agent fields did not parse");
		expect(parsed[key as keyof typeof parsed]).toEqual(expected);
=======
	test("parses blocking from boolean frontmatter", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			blocking: true,
		});

		expect(fields).toBeDefined();
		expect(fields?.blocking).toBe(true);
	});

	test("parses blocking from string frontmatter", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			blocking: "false",
		});

		expect(fields).toBeDefined();
		expect(fields?.blocking).toBe(false);
	});

	test("ignores invalid blocking values", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			blocking: "sometimes",
		});

		expect(fields).toBeDefined();
		expect(fields?.blocking).toBeUndefined();
	});
	test("parses legacy thinking key", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			thinking: "medium",
		});

		expect(fields).toBeDefined();
		expect(fields?.thinkingLevel).toBe(Effort.Medium);
	});

	test("prefers thinking-level over legacy thinking", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			thinking: "minimal",
			thinkingLevel: Effort.High,
		});

		expect(fields?.thinkingLevel).toBe(Effort.High);
	});
	test("accepts the auto thinking selector", () => {
		const fields = parseAgentFields({
			name: "worker",
			description: "desc",
			thinkingLevel: "auto",
		});

		expect(fields?.thinkingLevel).toBe(AUTO_THINKING);
	});

	test("rejects unknown thinking selectors", () => {
		const fields = parseAgentFields({
			name: "worker",
			description: "desc",
			thinkingLevel: "turbo",
		});

		expect(fields?.thinkingLevel).toBeUndefined();
	});

	test("keeps an explicitly empty tools list distinct from an absent one", () => {
		expect(parseAgentFields({ name: "quiet", description: "desc", tools: [] })?.tools).toEqual([]);
		expect(parseAgentFields({ name: "quiet", description: "desc" })?.tools).toBeUndefined();
		expect(parseAgentFields({ name: "quiet", description: "desc", tools: null })?.tools).toBeUndefined();
	});

	test.each([
		["empty string", ""],
		["non-string scalar", 42],
		["non-string array", [1, 2]],
	])("treats %s tools as an empty built-in allowlist", (_label, tools) => {
		expect(parseAgentFields({ name: "quiet", description: "desc", tools })?.tools).toEqual([]);
	});

	test("keeps string entries in mixed tools arrays and normalizes aliases", () => {
		expect(
			parseAgentFields({ name: "reader", description: "desc", tools: [1, "Read", true, "Search"] })?.tools,
		).toEqual(["read", "find"]);
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
	});

	test("gives a malformed tools declaration only the required child yield tool, not default built-ins", async () => {
		const plan = await resolveBuiltinToolPlan(
			{
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "",
				settings: Settings.isolated(),
				taskDepth: 1,
				requireYieldTool: true,
				enableLsp: false,
				skipPythonPreflight: true,
			},
			parse({ tools: 42 })?.tools,
		);
		expect(plan.names).toEqual(["yield"]);
	});
<<<<<<< HEAD
=======

	test("maps legacy search, grep and glob aliases onto the single find tool", () => {
		const fields = parseAgentFields({
			name: "reviewer",
			description: "desc",
			tools: ["Find", "Glob", "Search", "Grep"],
		});

		expect(fields?.tools).toEqual(["find"]);
	});

	test("parses autoloadSkills from array frontmatter", () => {
		const fields = parseAgentFields({
			name: "oracle",
			description: "desc",
			autoloadSkills: ["user-created-skill-a", "user-created-skill-b"],
		});

		expect(fields).toBeDefined();
		expect(fields?.autoloadSkills).toEqual(["user-created-skill-a", "user-created-skill-b"]);
	});

	test("parses autoloadSkills from CSV string", () => {
		const fields = parseAgentFields({
			name: "oracle",
			description: "desc",
			autoloadSkills: "user-created-skill-a, user-created-skill-b",
		});

		expect(fields).toBeDefined();
		expect(fields?.autoloadSkills).toEqual(["user-created-skill-a", "user-created-skill-b"]);
	});

	test("returns undefined autoloadSkills when field absent", () => {
		const fields = parseAgentFields({
			name: "oracle",
			description: "desc",
		});

		expect(fields).toBeDefined();
		expect(fields?.autoloadSkills).toBeUndefined();
	});

	test("returns undefined autoloadSkills for empty array", () => {
		const fields = parseAgentFields({
			name: "oracle",
			description: "desc",
			autoloadSkills: [],
		});

		expect(fields).toBeDefined();
		expect(fields?.autoloadSkills).toBeUndefined();
	});

	test("parses readSummarize from boolean frontmatter", () => {
		expect(parseAgentFields({ name: "scout", description: "desc", readSummarize: false })?.readSummarize).toBe(false);
		expect(parseAgentFields({ name: "scout", description: "desc", readSummarize: true })?.readSummarize).toBe(true);
	});

	test("parses readSummarize from string frontmatter", () => {
		expect(parseAgentFields({ name: "scout", description: "desc", readSummarize: "false" })?.readSummarize).toBe(
			false,
		);
	});

	test("ignores invalid readSummarize values", () => {
		expect(
			parseAgentFields({ name: "scout", description: "desc", readSummarize: "nope" })?.readSummarize,
		).toBeUndefined();
	});

	test("returns undefined readSummarize when field absent", () => {
		expect(parseAgentFields({ name: "scout", description: "desc" })?.readSummarize).toBeUndefined();
	});
	test("parses prewalk from boolean frontmatter", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: true })?.prewalk).toBe(true);
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: false })?.prewalk).toBe(false);
	});

	test("parses prewalk boolean strings as booleans", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: "true" })?.prewalk).toBe(true);
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: "false" })?.prewalk).toBe(false);
	});

	test("parses prewalk model pattern strings", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: " @smol " })?.prewalk).toBe("@smol");
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: "openai/gpt-5-mini" })?.prewalk).toBe(
			"openai/gpt-5-mini",
		);
	});

	test("ignores empty and absent prewalk values", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", prewalk: "  " })?.prewalk).toBeUndefined();
		expect(parseAgentFields({ name: "worker", description: "desc" })?.prewalk).toBeUndefined();
	});
	test("parses advisor from boolean frontmatter and boolean strings", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: true })?.advisor).toBe(true);
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: false })?.advisor).toBe(false);
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: "true" })?.advisor).toBe(true);
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: "false" })?.advisor).toBe(false);
	});

	test("parses advisor model pattern strings and ignores empty/absent values", () => {
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: " moonshot/k3 " })?.advisor).toBe(
			"moonshot/k3",
		);
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: "@smol:high" })?.advisor).toBe(
			"@smol:high",
		);
		expect(parseAgentFields({ name: "worker", description: "desc", advisor: "  " })?.advisor).toBeUndefined();
		expect(parseAgentFields({ name: "worker", description: "desc" })?.advisor).toBeUndefined();
	});
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
});
