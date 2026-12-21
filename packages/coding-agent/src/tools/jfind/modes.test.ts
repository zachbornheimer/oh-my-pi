import { describe, expect, it } from "bun:test";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import {
	contentParams,
	type FindMode,
	type FindToolInput,
	inferFindMode,
	nameParams,
	resolveFindMode,
	scopeWithGlob,
} from "./modes";

describe("original find mode selection", () => {
	it.each([
		[{ query: "retry handling", grep_keywords: [], path: "src" }, "semantic"],
		[{ pattern: "retry", glob: "*.ts", path: "src", case: false, gitignore: false, skip: null }, "content"],
		[{ glob: "*.ts", hidden: false, gitignore: false, limit: 1 }, "names"],
		[{ path: "src" }, "names"],
		[{ path: " SESSION://?since=yesterday ", query: "retry", grep_keywords: ["timeout"] }, "sessions"],
	] satisfies Array<[FindToolInput, FindMode]>)("resolves %j as %s", (params, mode) => {
		expect(resolveFindMode(params)).toBe(mode);
	});

	it("infers session, query, pattern, then names precedence without validating conflicts", () => {
		expect(inferFindMode({ path: "session://", query: "x", pattern: "y", glob: "*" })).toBe("sessions");
		expect(inferFindMode({ query: "x", pattern: "y", glob: "*" })).toBe("semantic");
		expect(inferFindMode({ pattern: "y", glob: "*" })).toBe("content");
		expect(inferFindMode({ query: " \n", pattern: "y" })).toBe("content");
		expect(inferFindMode({ pattern: "\t", path: "src" })).toBe("names");
		expect(inferFindMode({})).toBe("semantic");
	});

	it.each([
		{ query: "retry", pattern: "retry" },
		{ query: "retry", glob: "*.ts" },
	])("rejects a query mixed with exact search: %j", params => {
		expect(() => resolveFindMode(params)).toThrow(ToolError);
		expect(() => resolveFindMode(params)).toThrow(/judged search that can miss/);
	});

	it("reports all four alternatives when no nonblank search argument exists", () => {
		for (const params of [{}, { query: " \t", pattern: "", glob: "\n", path: " " }]) {
			expect(() => resolveFindMode(params)).toThrow(/needs something to search for/);
			expect(() => resolveFindMode(params)).toThrow(/session:\/\/[\s\S]*`query`[\s\S]*`pattern`[\s\S]*`glob`/);
		}
	});

	it("requires session queries and diagnoses exact-mode conflicts before missing queries", () => {
		expect(() => resolveFindMode({ path: "session://", query: " " })).toThrow(/needs `query`/);
		expect(() => resolveFindMode({ path: "session://", pattern: "x" })).toThrow(/cannot be combined/);
		expect(() => resolveFindMode({ path: "session://", query: "retry", glob: "*" })).toThrow(/cannot be combined/);
	});

	it.each([
		[{ query: "retry", limit: 1 }, /`limit` does not apply to semantic mode/],
		[{ pattern: "retry", hidden: false }, /`hidden` does not apply to content mode/],
		[{ glob: "*.ts", case: false, skip: null }, /`case`, `skip` do not apply to names mode/],
		[{ path: "session://", query: "retry", gitignore: false }, /`gitignore` does not apply to sessions mode/],
		[{ pattern: "retry", query: " " }, /`query` does not apply to content mode/],
		[{ path: "src", pattern: " " }, /`pattern` does not apply to names mode/],
	] satisfies Array<[FindToolInput, RegExp]>)("rejects supplied but unused arguments in %j", (params, message) => {
		expect(() => resolveFindMode(params)).toThrow(message);
	});

	it("ignores explicitly undefined arguments but not empty keyword arrays", () => {
		expect(resolveFindMode({ pattern: "retry", query: undefined, hidden: undefined })).toBe("content");
		expect(() => resolveFindMode({ path: "src", grep_keywords: [] })).toThrow(/`grep_keywords` does not apply/);
	});
});

describe("original find scope composition", () => {
	it("joins every root with every glob, retaining exclusions once in their original position", () => {
		expect(scopeWithGlob(" src/// ; !vendor/** ; test/ ; ", " *.ts ; **/*.md ; ")).toBe(
			"src/*.ts;src/**/*.md;!vendor/**;test/*.ts;test/**/*.md",
		);
	});

	it("returns the path verbatim without a nonblank glob, and normalizes glob-only lists", () => {
		expect(scopeWithGlob(undefined, undefined)).toBeUndefined();
		expect(scopeWithGlob(" src/ ; test ", " \t")).toBe(" src/ ; test ");
		expect(scopeWithGlob(undefined, " *.ts ; ; *.md ")).toBe("*.ts;*.md");
		expect(scopeWithGlob(" \t", "*.ts")).toBe("*.ts");
	});

	it("rejects a glob-bearing root only when another glob is applied", () => {
		expect(scopeWithGlob("src/**/*.ts", undefined)).toBe("src/**/*.ts");
		expect(() => scopeWithGlob("src/**", "*.ts")).toThrow(/already contains a glob/);
		expect(scopeWithGlob("!src/**", "*.ts")).toBe("!src/**");
	});

	it("preserves the original treatment of empty semicolon lists and absolute glob entries", () => {
		expect(scopeWithGlob("src", " ; ; ")).toBe("");
		expect(scopeWithGlob(" ; ; ", "*.ts")).toBe("");
		expect(scopeWithGlob("/", "*.ts")).toBe("/*.ts");
		expect(scopeWithGlob("src/", "/tmp/*.ts")).toBe("src//tmp/*.ts");
	});
});

describe("original exact-engine parameter translation", () => {
	it("omits undefined keys instead of passing them to engine validators", () => {
		expect(contentParams({})).toEqual({ pattern: "" });
		expect(nameParams({})).toEqual({});
		expect(contentParams({ pattern: "x", path: undefined, case: undefined, skip: undefined })).toEqual({
			pattern: "x",
		});
	});

	it("retains false, null, and whitespace pattern values and joins the content scope", () => {
		expect(
			contentParams({ pattern: " x ", path: "src;test", glob: "*.ts", case: false, gitignore: false, skip: null }),
		).toEqual({
			pattern: " x ",
			path: "src/*.ts;test/*.ts",
			case: false,
			gitignore: false,
			skip: null,
		});
	});

	it("translates names options without forwarding parameters from other modes", () => {
		expect(
			nameParams({ path: "src/", glob: "*.ts", hidden: false, gitignore: false, limit: 2, query: "unused" }),
		).toEqual({
			path: "src/*.ts",
			hidden: false,
			gitignore: false,
			limit: 2,
		});
	});
});
