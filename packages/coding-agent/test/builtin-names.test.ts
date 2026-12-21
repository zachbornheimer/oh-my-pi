import { describe, expect, it } from "bun:test";
import { normalizeToolName } from "../src/tools/builtin-names";

describe("normalizeToolName", () => {
	it("maps legacy builtin aliases without touching plugin case", () => {
<<<<<<< HEAD
		for (const legacy of ["search", "Search", "grep", "Grep", "glob", "Glob"]) {
			expect(normalizeToolName(legacy)).toBe("find");
		}
=======
		expect(normalizeToolName("search")).toBe("find");
		expect(normalizeToolName("grep")).toBe("find");
		expect(normalizeToolName("glob")).toBe("find");
>>>>>>> 41faccf8c8bb64fc0ab4706c444177ae95bbc85f
		expect(normalizeToolName("Read")).toBe("read");
		expect(normalizeToolName("CaseAdd")).toBe("CaseAdd");
		expect(normalizeToolName("Constructor")).toBe("Constructor");
	});
});
