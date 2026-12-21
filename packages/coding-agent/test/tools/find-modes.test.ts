import { describe, expect, it } from "bun:test";
import {
	contentParams,
	type FindMode,
	type FindToolInput,
	inferFindMode,
	nameParams,
	resolveFindCall,
	scopeWithGlob,
} from "../../src/tools/jfind/modes";
import { explainIgnored } from "../../src/tools/jfind/usage";
import { ToolError } from "../../src/tools/tool-errors";

describe("find mode selection", () => {
	const routes: Array<[FindToolInput, FindMode]> = [
		[{ path: " SESSION://?since=today ", query: "memory", pattern: "literal", glob: "*.ts" }, "sessions"],
		[{ query: "retry behavior", pattern: "RetryBudget", glob: "*.ts" }, "content"],
		[{ query: "retry behavior", pattern: " \n ", glob: "*.ts" }, "semantic"],
		[{ query: "retry behavior", path: "src" }, "semantic"],
		[{ query: "  ", path: "src" }, "names"],
		[{ glob: "*.ts" }, "names"],
		[{ path: "src" }, "names"],
		[{}, "semantic"],
	];
	it.each(routes)("routes %j to %s", (input, mode) => {
		expect(inferFindMode(input)).toBe(mode);
	});

	it("rejects missing descriptions even when a session call contains file search arguments", () => {
		for (const query of [undefined, "", " \n "]) {
			expect(() => resolveFindCall({ path: "session://", pattern: "retry", query })).toThrow(ToolError);
			expect(() => resolveFindCall({ path: "session://", pattern: "retry", query })).toThrow(
				"needs `query` describing the past session",
			);
		}
	});

	it("explains all available modes when no search input is present", () => {
		expect(() => resolveFindCall({ query: " ", pattern: "\n", glob: "\t", path: " " })).toThrow(
			"`find` needs a `query`, `pattern`, `glob` or `path`.",
		);
		expect(() => resolveFindCall({})).toThrow("session://");
	});

	it("reports unused inputs in call order without treating echoed neutral values as instructions", () => {
		const call = resolveFindCall({
			pattern: "retry",
			query: "retry logic",
			hidden: true,
			limit: 5,
			grep_keywords: ["budget"],
		});
		expect(call).toEqual({ mode: "content", ignoredKeys: ["query", "hidden", "limit", "grep_keywords"] });
		expect(
			resolveFindCall({
				query: "retry logic",
				case: true,
				gitignore: true,
				hidden: false,
				skip: 0,
				grep_keywords: [],
			}).ignoredKeys,
		).toEqual([]);
	});

	it("distinguishes non-default unused values from empty arrays and null skip", () => {
		expect(resolveFindCall({ path: "src", case: false, skip: 2, grep_keywords: ["retry"] }).ignoredKeys).toEqual([
			"case",
			"skip",
			"grep_keywords",
		]);
		expect(resolveFindCall({ path: "src", skip: null, grep_keywords: [] }).ignoredKeys).toEqual([]);
		expect(resolveFindCall({ path: "src", query: " " })).toEqual({ mode: "names", ignoredKeys: ["query"] });
	});

	it("permits session keywords but reports file-only controls", () => {
		const call = resolveFindCall({
			query: "memory tooling",
			grep_keywords: ["deepseek"],
			path: "session://?since=yesterday",
			pattern: "literal",
			glob: "*.ts",
			limit: 10,
		});
		expect(call).toEqual({ mode: "sessions", ignoredKeys: ["pattern", "glob", "limit"] });
	});
});

describe("find ignored-argument wording", () => {
	it("tells a content search why its description was dropped and how to search by description instead", () => {
		const [note] = explainIgnored("content", ["query"]);
		expect(note).toContain("`query` was not used: a `pattern` was given");
		expect(note).toContain("Drop `pattern` to search by description instead.");
	});

	it("does not blame a pattern for a blank description in a mode that has none", () => {
		const [note] = explainIgnored("names", ["query"]);
		expect(note).toContain("`query` does not apply to names mode");
		expect(note).not.toContain("a `pattern` was given");
	});

	it("names each ignored argument, the mode, and what that mode takes, in the order given", () => {
		const notes = explainIgnored("sessions", ["pattern", "glob", "limit"]);
		expect(notes.map(note => note.split("`")[1])).toEqual(["pattern", "glob", "limit"]);
		for (const note of notes) {
			expect(note).toContain("does not apply to sessions mode");
			expect(note).toContain("omp --resume <id>");
		}
		expect(explainIgnored("semantic", [])).toEqual([]);
	});
});

describe("find scope composition", () => {
	it("leaves paths untouched without a nonblank glob", () => {
		expect(scopeWithGlob(undefined, undefined)).toBeUndefined();
		expect(scopeWithGlob(" src/ ; lib ", " \n ")).toBe(" src/ ; lib ");
		expect(scopeWithGlob("src/**/*.ts", undefined)).toBe("src/**/*.ts");
	});

	it("trims empty entries and expands roots in root-major order", () => {
		expect(scopeWithGlob(" src/// ; ; lib/ ; ", " *.ts ; ; *.tsx ")).toBe("src/*.ts;src/*.tsx;lib/*.ts;lib/*.tsx");
		expect(scopeWithGlob(undefined, " *.ts ; ; *.md ")).toBe("*.ts;*.md");
		expect(scopeWithGlob(" \n ", "*.ts")).toBe("*.ts");
	});

	it("preserves excluded roots once and prefixes filename patterns literally", () => {
		expect(scopeWithGlob("src;!**/vendor/**;lib", "*.ts;!*.test.ts")).toBe(
			"src/*.ts;src/!*.test.ts;!**/vendor/**;lib/*.ts;lib/!*.test.ts",
		);
	});

	it.each(["src/**/*.ts", "src/[ab]", "src/{a,b}", "src/what?"])("rejects composing a glob onto %s", root => {
		expect(() => scopeWithGlob(root, "*.md")).toThrow(ToolError);
		expect(() => scopeWithGlob(root, "*.md")).toThrow("already contains a glob");
	});

	it("retains separator-only and slash-root composition behavior", () => {
		expect(scopeWithGlob("src;lib", "; ;")).toBe("");
		expect(scopeWithGlob("; ;", "*.ts")).toBe("");
		expect(scopeWithGlob("/", "*.ts")).toBe("/*.ts");
	});
});

describe("find argument projection", () => {
	const input: FindToolInput = {
		pattern: "RetryBudget",
		query: "retry behavior",
		grep_keywords: ["retry"],
		path: "src;lib/",
		glob: "*.ts;*.tsx",
		case: false,
		gitignore: false,
		hidden: true,
		limit: 7,
		skip: null,
	};

	it("passes only content controls to grep, including explicit false and null", () => {
		expect(contentParams(input)).toStrictEqual({
			pattern: "RetryBudget",
			path: "src/*.ts;src/*.tsx;lib/*.ts;lib/*.tsx",
			case: false,
			gitignore: false,
			skip: null,
		});
		expect(contentParams({})).toStrictEqual({ pattern: "" });
	});

	it("passes only filename controls to glob without inventing absent properties", () => {
		expect(nameParams(input)).toStrictEqual({
			path: "src/*.ts;src/*.tsx;lib/*.ts;lib/*.tsx",
			hidden: true,
			gitignore: false,
			limit: 7,
		});
		expect(nameParams({})).toStrictEqual({});
		expect(nameParams({ path: "src", hidden: false })).toStrictEqual({ path: "src", hidden: false });
	});
});
