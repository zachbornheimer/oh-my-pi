import { describe, expect, it } from "bun:test";
import { orderBySpareRunway } from "../../src/session/fallback-usage-rank";

const entry = (candidate: string, spareRunwayHours: number | undefined, paidRoute = false) => ({
	candidate,
	paidRoute,
	spareRunwayHours,
});

describe("orderBySpareRunway", () => {
	it("puts the subscription with the most spare runway first", () => {
		const order = orderBySpareRunway([entry("short", 10), entry("long", 200), entry("middle", 80)]);
		expect(order).toEqual(["long", "middle", "short"]);
	});

	it("keeps chain order between equal runways", () => {
		expect(orderBySpareRunway([entry("a", 50), entry("b", 50)])).toEqual(["a", "b"]);
	});

	it("ranks an unbounded runway above any finite one", () => {
		expect(orderBySpareRunway([entry("busy", 500), entry("idle", Number.POSITIVE_INFINITY)])).toEqual([
			"idle",
			"busy",
		]);
	});

	it("tries entries with no measured runway after measured ones, in chain order", () => {
		expect(
			orderBySpareRunway([entry("blind", undefined), entry("measured", 5), entry("also-blind", undefined)]),
		).toEqual(["measured", "blind", "also-blind"]);
	});

	it("tries a paid route last even when it is listed first or has the larger runway", () => {
		expect(orderBySpareRunway([entry("paid", 900, true), entry("sub", 1), entry("blind", undefined)])).toEqual([
			"sub",
			"blind",
			"paid",
		]);
	});
});
