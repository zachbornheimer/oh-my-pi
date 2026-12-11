import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { assertScopedSearch, resumableTimeoutHint } from "../../src/tools/jfind/search-scope";

const cwd = path.join(os.tmpdir(), "scoped-search");

describe("assertScopedSearch", () => {
	test("refuses a bare dot and names fd and rg", () => {
		expect(() => assertScopedSearch(["."], cwd)).toThrow(/Search scope too broad/);
		expect(() => assertScopedSearch([" . "], cwd)).toThrow(/`fd`/);
		expect(() => assertScopedSearch(["."], cwd)).toThrow(/`rg`/);
	});

	test("refuses the home directory", () => {
		expect(() => assertScopedSearch([os.homedir()], cwd)).toThrow(/unscoped tree/);
		expect(() => assertScopedSearch(["~/"], cwd)).toThrow(/unscoped tree/);
		expect(() => assertScopedSearch(["~"], cwd)).toThrow(/unscoped tree/);
	});

	test("refuses every spelling of the working directory", () => {
		expect(() => assertScopedSearch([cwd], cwd)).toThrow(/unscoped tree/);
		expect(() => assertScopedSearch(["src/.."], cwd)).toThrow(/unscoped tree/);
	});

	test("allows a subdirectory, a leading glob, the workspace-root alias, and an omitted path", () => {
		expect(() => assertScopedSearch(["src"], cwd)).not.toThrow();
		expect(() => assertScopedSearch(["packages/name/*.ts"], cwd)).not.toThrow();
		expect(() => assertScopedSearch(["*.ts"], cwd)).not.toThrow();
		expect(() => assertScopedSearch(["/"], cwd)).not.toThrow();
		expect(() => assertScopedSearch(["~foo/src"], cwd)).not.toThrow();
		expect(() => assertScopedSearch([], cwd)).not.toThrow();
	});

	test("a timeout hint says how to resume", () => {
		expect(resumableTimeoutHint("src")).toContain("page past the files");
	});
});
