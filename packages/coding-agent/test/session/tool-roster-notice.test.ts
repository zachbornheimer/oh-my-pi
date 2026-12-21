import { describe, expect, test } from "bun:test";

import { formatToolRosterNotice } from "@oh-my-pi/pi-coding-agent/session/tool-roster-notice";

describe("tool roster notice", () => {
	test("names a removal and an addition inside the system-notice envelope", () => {
		const text = formatToolRosterNotice(["hindsight"], ["grep"]);
		expect(text).toBeDefined();
		expect(text?.startsWith("<system-notice>\n")).toBe(true);
		expect(text?.endsWith("\n</system-notice>")).toBe(true);
		expect(text).toContain("Now available: hindsight.");
		expect(text).toContain("No longer available: grep.");
		// The envelope is what session dumps frame on; keep the schema authority line.
		expect(text).toContain("authoritative for the full set");
	});

	test("announces only the side that changed", () => {
		const removedOnly = formatToolRosterNotice([], ["grep"]);
		expect(removedOnly).toContain("No longer available: grep.");
		expect(removedOnly).not.toContain("Now available");
	});

	test("says nothing when the roster did not change", () => {
		expect(formatToolRosterNotice([], [])).toBeUndefined();
	});
});
