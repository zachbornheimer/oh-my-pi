import { describe, expect, it } from "bun:test";
import { formatTimeoutNotice } from "@oh-my-pi/pi-coding-agent/tools/details/bash";

describe("formatTimeoutNotice", () => {
	it("names the deadline when the run lived about that long", () => {
		expect(formatTimeoutNotice(120_000)).toBe("timed out after 120s");
		expect(formatTimeoutNotice(120_000, 119_600)).toBe("timed out after 120s");
	});

	it("names how long the run lived when the kill beat the deadline", () => {
		expect(formatTimeoutNotice(120_000, 15_200)).toBe("stopped after 15s, before its 120s deadline");
	});

	it("rounds a sub-second kill up to 1s", () => {
		expect(formatTimeoutNotice(30_000, 400)).toBe("stopped after 1s, before its 30s deadline");
	});

	it("says nothing about a deadline it was not given", () => {
		expect(formatTimeoutNotice(undefined, 4_000)).toBe("timed out");
	});
});
