import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai";
import { SessionStatsTracker } from "../../src/session/session-stats";

const usage = (total: number): Usage =>
	({
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	}) as Usage;

const assistant = (provider: string, total: number) => ({
	role: "assistant",
	content: [],
	provider,
	usage: usage(total),
});

const sideCall = (provider: string, total: number) => ({
	type: "model_usage",
	id: `${provider}-${total}`,
	provider,
	usage: usage(total),
});

function trackerOver(messages: unknown[], branch: unknown[]): SessionStatsTracker {
	return new SessionStatsTracker({
		agent: { state: { messages } },
		session: {},
		modelRegistry: {},
		model: () => undefined,
		sessionManager: {
			getBranchView: () => branch,
			getSessionFile: () => undefined,
			getSessionId: () => "s1",
		},
	} as never);
}

describe("session stats paid routes", () => {
	it("counts assistant turns and side calls on pay-per-token providers, and nothing else", () => {
		const tracker = trackerOver(
			[assistant("gw", 0.4), assistant("openrouter", 0.02)],
			[sideCall("vercel-ai-gateway", 0.1), sideCall("xai-oauth", 0)],
		);
		tracker.getContextUsage = () => undefined;
		const stats = tracker.getSessionStats();
		expect(stats.paidRoutes?.calls).toBe(2);
		expect(stats.paidRoutes?.cost).toBeCloseTo(0.12, 9);
		expect(Object.keys(stats.paidRoutes?.byProvider ?? {}).sort()).toEqual(["openrouter", "vercel-ai-gateway"]);
	});

	it("omits paidRoutes when every call ran on a subscription or gateway route", () => {
		const tracker = trackerOver([assistant("gw", 0.4)], [sideCall("xai-oauth", 0)]);
		tracker.getContextUsage = () => undefined;
		expect(tracker.getSessionStats().paidRoutes).toBeUndefined();
	});
});
