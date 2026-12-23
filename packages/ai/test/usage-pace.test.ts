import { describe, expect, it } from "bun:test";
import type { UsageLimit } from "../src/usage";
import { computePacedCeiling, formatPaceDuration, formatUsagePace, usagePace } from "../src/usage-pace";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 24 * 3_600_000;

const weekly = (usedFraction: number, resetsInDays: number, overrides: Partial<UsageLimit> = {}): UsageLimit => ({
	id: "anthropic:7d",
	label: "Weekly",
	scope: { provider: "anthropic" },
	window: { id: "7d", label: "7 Day", durationMs: 7 * DAY, resetsAt: NOW + resetsInDays * DAY },
	amount: { usedFraction, unit: "percent" },
	...overrides,
});

describe("computePacedCeiling", () => {
	it("allows the whole usable share inside the final day and for windows of a day or less", () => {
		expect(computePacedCeiling(24, 168)).toBeCloseTo(0.9, 9);
		expect(computePacedCeiling(1, 168)).toBeCloseTo(0.9, 9);
		expect(computePacedCeiling(3, 5)).toBeCloseTo(0.9, 9);
	});

	it("grows linearly so the reserve is reached during the final day", () => {
		expect(computePacedCeiling(168, 168)).toBeCloseTo((0.9 * 24) / 168, 9);
		expect(computePacedCeiling(96, 168)).toBeCloseTo((0.9 * 96) / 168, 9);
	});

	it("honours a custom reserve and an unknown remaining time", () => {
		expect(computePacedCeiling(Number.NaN, 168, 0.25)).toBeCloseTo(0.75, 9);
		expect(computePacedCeiling(48, 168, 0.5)).toBeCloseTo((0.5 * 144) / 168, 9);
	});
});

describe("usagePace", () => {
	it("is on pace when the cycle-average burn outlasts the reset", () => {
		const pace = usagePace(weekly(0.5, 3), NOW, 0.1)!;
		expect(pace.burnPerDay).toBeCloseTo(0.125, 9);
		expect(pace.runwayHours).toBeCloseTo(96, 9);
		expect(pace.resetsInHours).toBeCloseTo(72, 9);
		expect(pace.emptyBeforeReset).toBe(false);
		expect(formatUsagePace(pace)).toBe("on pace");
	});

	it("projects empty before the reset when burn is ahead of the clock", () => {
		const pace = usagePace(weekly(0.8, 3), NOW, 0.1)!;
		expect(pace.runwayHours).toBeCloseTo(24, 9);
		expect(pace.emptyBeforeReset).toBe(true);
		expect(formatUsagePace(pace)).toBe("empty in 1d");
	});

	it("has an unbounded runway when nothing was used", () => {
		const pace = usagePace(weekly(0, 3), NOW, 0.1)!;
		expect(pace.runwayHours).toBe(Number.POSITIVE_INFINITY);
		expect(pace.emptyBeforeReset).toBe(false);
	});

	it("classifies reserve, ahead of the paced ceiling and within it", () => {
		expect(usagePace(weekly(0.95, 3), NOW, 0.1)!.tier).toBe("reserve");
		expect(usagePace(weekly(0.9, 3), NOW, 0.1)!.tier).toBe("reserve");
		expect(usagePace(weekly(0.5, 6), NOW, 0.1)!.tier).toBe("healthy-ahead");
		expect(usagePace(weekly(0.05, 6), NOW, 0.1)!.tier).toBe("healthy-paced");
	});

	it("is unmeasurable without a duration, a reset time, a future reset or elapsed time", () => {
		expect(usagePace(weekly(0.5, 3, { window: undefined }), NOW, 0.1)).toBeUndefined();
		expect(
			usagePace(weekly(0.5, 3, { window: { id: "7d", label: "7 Day", resetsAt: NOW + 3 * DAY } }), NOW, 0.1),
		).toBeUndefined();
		expect(
			usagePace(weekly(0.5, 3, { window: { id: "7d", label: "7 Day", durationMs: 7 * DAY } }), NOW, 0.1),
		).toBeUndefined();
		expect(usagePace(weekly(0.5, -1), NOW, 0.1)).toBeUndefined();
		expect(usagePace(weekly(0.5, 7), NOW, 0.1)).toBeUndefined();
		expect(usagePace(weekly(0.5, 3, { amount: { unit: "usd", used: 12 } }), NOW, 0.1)).toBeUndefined();
	});

	it("clamps overage to a fully used window", () => {
		const pace = usagePace(weekly(1.4, 3), NOW, 0.1)!;
		expect(pace.usedFraction).toBe(1);
		expect(pace.runwayHours).toBe(0);
		expect(pace.tier).toBe("reserve");
	});
});

describe("usagePace days ahead of pace", () => {
	it("is zero within the paced ceiling and counts whole paced days once ahead of it", () => {
		// 7d window, 3d left, reserve 0.1: the ceiling is 0.9 * 5/7 = 0.643 now, 0.771 a day on, 0.9 two days on.
		expect(usagePace(weekly(0.5, 3), NOW, 0.1)!.daysAheadOfPace).toBe(0);
		expect(usagePace(weekly(0.7, 3), NOW, 0.1)!.daysAheadOfPace).toBe(1);
		expect(usagePace(weekly(0.85, 3), NOW, 0.1)!.daysAheadOfPace).toBe(2);
	});

	it("is unbounded inside the reserve and zero when nothing was used", () => {
		expect(usagePace(weekly(0.95, 3), NOW, 0.1)!.daysAheadOfPace).toBe(Number.POSITIVE_INFINITY);
		expect(usagePace(weekly(0, 3), NOW, 0.1)!.daysAheadOfPace).toBe(0);
	});
});
describe("formatPaceDuration", () => {
	it("reads like quota-axi", () => {
		expect(formatPaceDuration(0.4)).toBe("24m");
		expect(formatPaceDuration(11)).toBe("11h");
		expect(formatPaceDuration(24)).toBe("1d");
		expect(formatPaceDuration(100)).toBe("4d 4h");
	});
});
