import { describe, expect, test } from "bun:test";

import { formatToolRosterNotice } from "@oh-my-pi/pi-coding-agent/session/tool-roster-notice";

describe("tool roster notice", () => {
	test("names a mid-session removal and addition", () => {
		const text = formatToolRosterNotice(["hindsight"], ["grep"]);
		expect(text).toContain("Now available: hindsight");
		expect(text).toContain("No longer available: grep");
		expect(text).toContain("discover_tools");
	});

	test("says nothing when the roster did not change", () => {
		expect(formatToolRosterNotice([], [])).toBeUndefined();
	});
});
