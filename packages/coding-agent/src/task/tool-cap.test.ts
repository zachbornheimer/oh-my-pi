import { describe, expect, test } from "bun:test";
import { capSubagentToolNames, PROVIDER_TOOL_CAP, TOOL_DISCOVERY_NAME } from "./tool-cap";

const catalog = (count: number): string[] => Array.from({ length: count }, (_, index) => `tool_${index}`);

describe("capSubagentToolNames", () => {
	test("leaves a catalog under the cap unchanged", () => {
		const enabled = ["read", "bash", "write"];
		expect(capSubagentToolNames({ enabled })).toEqual(enabled);
	});

	test("a parked agent with a large catalog stays under the provider cap and keeps discovery", () => {
		const enabled = [...catalog(600), TOOL_DISCOVERY_NAME];
		const capped = capSubagentToolNames({ enabled });
		expect(capped.length).toBeLessThanOrEqual(PROVIDER_TOOL_CAP);
		expect(capped.at(-1)).toBe(TOOL_DISCOVERY_NAME);
		expect(capped).toContain("tool_0");
		expect(capped).not.toContain("tool_500");
	});

	test("a declared subset is kept even when the catalog is larger than the cap", () => {
		const enabled = catalog(600);
		const declared = ["tool_400", "tool_1", "tool_1"];
		expect(capSubagentToolNames({ enabled, declared })).toEqual(["tool_400", "tool_1"]);
	});

	test("a declared subset that itself exceeds the cap is trimmed and keeps discovery", () => {
		const declared = [...catalog(200), TOOL_DISCOVERY_NAME];
		const capped = capSubagentToolNames({ enabled: declared, declared, cap: 8 });
		expect(capped).toHaveLength(8);
		expect(capped.at(-1)).toBe(TOOL_DISCOVERY_NAME);
		expect(capped.slice(0, 7)).toEqual(catalog(7));
	});

	test("does not invent a discovery tool the session does not have", () => {
		const capped = capSubagentToolNames({ enabled: catalog(20), cap: 4 });
		expect(capped).toEqual(["tool_0", "tool_1", "tool_2"]);
		expect(capped).not.toContain(TOOL_DISCOVERY_NAME);
	});

	test("ignores a declared name that is not enabled", () => {
		expect(capSubagentToolNames({ enabled: ["read"], declared: ["missing", "read"] })).toEqual(["read"]);
	});
});
