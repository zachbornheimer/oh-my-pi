import { describe, expect, it } from "bun:test";
import { buildSystemPrompt } from "../src/system-prompt";

async function specialized(names: string[]): Promise<string> {
	const tools = new Map(names.map(name => [name, { name, label: name, description: name }] as const));
	const { systemPrompt } = await buildSystemPrompt({
		cwd: "/tmp",
		personality: "none",
		activeRepoContext: null,
		contextFiles: [],
		skills: [],
		tools: tools as never,
		toolNames: names,
	} as never);
	const text = systemPrompt.join("\n");
	const start = text.indexOf("# Specialized Tools");
	return text.slice(start, text.indexOf("\n#", start + 1));
}

describe("system prompt find guidance", () => {
	it("routes known strings to `pattern`, known names to `glob`, and behavior-only searches to `query` on the unified find tool", async () => {
		const section = await specialized(["find"]);
		// The literal-vs-semantic split lives on `find`'s own arguments, not on
		// separate grep/glob tools: `pattern` for exact strings/regexes, `glob`
		// for names, and `query` only when neither is known.
		expect(section).toContain("Known string/regex: `pattern` (exact, complete); known names: `glob`");
		expect(section).toContain("`find` with `query` (judged, can miss) FIRST");
	});

	it("names no separate grep/glob tool, even when those names are active", async () => {
		const onlyFind = await specialized(["find"]);
		const withLegacyNames = await specialized(["find", "grep", "glob"]);
		// grep/glob are no longer tools of their own: requesting them adds no
		// guidance and names nothing.
		expect(withLegacyNames).toBe(onlyFind);
		expect(withLegacyNames).not.toContain("search it directly with `grep`");
		expect(withLegacyNames).not.toContain("(file names: `glob`)");
	});
});
