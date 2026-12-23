import { describe, expect, it } from "bun:test";
import { orderByPacePass } from "../../src/session/fallback-usage-rank";

const entry = (candidate: string, daysAheadOfPace: number | undefined, paidRoute = false) => ({
	candidate,
	paidRoute,
	daysAheadOfPace,
});

describe("orderByPacePass", () => {
	it("walks subscriptions within their paced ceiling in chain order", () => {
		expect(orderByPacePass([entry("gw", 0), entry("direct", 0), entry("other", 0)])).toEqual([
			"gw",
			"direct",
			"other",
		]);
	});

	it("treats an unmeasured window as within pace, in chain order", () => {
		expect(orderByPacePass([entry("blind", undefined), entry("measured", 0), entry("also-blind", undefined)])).toEqual([
			"blind",
			"measured",
			"also-blind",
		]);
	});

	it("tries an entry one paced day ahead only after every entry within pace", () => {
		expect(orderByPacePass([entry("first", 1), entry("second", 0), entry("third", 0)])).toEqual([
			"second",
			"third",
			"first",
		]);
	});

	it("relaxes the ceiling a day at a time, re-walking the chain in written order each pass", () => {
		expect(
			orderByPacePass([entry("a", 2), entry("b", 1), entry("c", 2), entry("d", 1), entry("e", 0)]),
		).toEqual(["e", "b", "d", "a", "c"]);
	});

	it("tries every paid route after every subscription, however far ahead of pace", () => {
		expect(orderByPacePass([entry("paid", 0, true), entry("far-ahead", 6), entry("sub", 0)])).toEqual([
			"sub",
			"far-ahead",
			"paid",
		]);
	});

	it("keeps chain order among paid routes", () => {
		expect(orderByPacePass([entry("paid-a", 0, true), entry("paid-b", undefined, true)])).toEqual([
			"paid-a",
			"paid-b",
		]);
	});
});
