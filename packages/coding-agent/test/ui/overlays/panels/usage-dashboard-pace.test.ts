import { describe, expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { buildProviderCards } from "../../../../src/ui/overlays/panels/usage-dashboard-model";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;

const weekly = (usedFraction: number, resetsInDays: number, accountId = "a"): UsageReport => ({
	provider: "anthropic",
	fetchedAt: NOW,
	metadata: { email: `${accountId}@test` },
	limits: [
		{
			id: "anthropic:7d",
			label: "Weekly",
			scope: { provider: "anthropic", windowId: "7d", accountId },
			window: { id: "7d", label: "7d", durationMs: 7 * DAY, resetsAt: NOW + resetsInDays * DAY },
			amount: { usedFraction, unit: "percent" },
			status: "ok",
		} as UsageLimit,
	],
});

describe("usage dashboard pace", () => {
	it("labels a row `on pace` while the cycle-average burn outlasts the reset", () => {
		const [card] = buildProviderCards([weekly(0.5, 3)], NOW);
		const row = card!.windows[0]!;
		expect(row.paceLabel).toBe("on pace");
		expect(row.pace?.emptyBeforeReset).toBe(false);
	});

	it("labels a row `empty in 1d` when burn is ahead of the reset clock", () => {
		const [card] = buildProviderCards([weekly(0.8, 3)], NOW);
		expect(card!.windows[0]!.paceLabel).toBe("empty in 1d");
	});

	it("paces the fullest account's window, the one that binds", () => {
		const [card] = buildProviderCards([weekly(0.2, 3, "low"), weekly(0.8, 3, "high")], NOW);
		expect(card!.windows[0]!.paceLabel).toBe("empty in 1d");
	});

	it("leaves a row unpaced when its window has no duration or reset", () => {
		const bare = weekly(0.5, 3);
		const limit = bare.limits[0]!;
		const [card] = buildProviderCards([{ ...bare, limits: [{ ...limit, window: { id: "7d", label: "7d" } }] }], NOW);
		expect(card!.windows[0]!.pace).toBeUndefined();
		expect(card!.windows[0]!.paceLabel).toBeUndefined();
	});

	it("counts the reserve against the configured fraction", () => {
		const [loose] = buildProviderCards([weekly(0.92, 6)], NOW, [], 0.05);
		const [strict] = buildProviderCards([weekly(0.92, 6)], NOW, [], 0.1);
		expect(loose!.windows[0]!.pace?.tier).toBe("healthy-ahead");
		expect(strict!.windows[0]!.pace?.tier).toBe("reserve");
	});
});
