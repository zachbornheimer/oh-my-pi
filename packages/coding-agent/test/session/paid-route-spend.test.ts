import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai";
import {
	formatPaidRouteSpend,
	isPaidRouteModel,
	isPaidRouteProvider,
	paidRouteSpend,
} from "../../src/session/paid-route-spend";

const usage = (total: number): Usage =>
	({
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	}) as Usage;
const call = (provider: string, cost: number) => ({
	provider,
	usage: usage(cost),
});

describe("paid route spend", () => {
	it("treats vercel-ai-gateway and openrouter as paid, and subscription or gateway providers as not", () => {
		expect(isPaidRouteProvider("vercel-ai-gateway")).toBe(true);
		expect(isPaidRouteProvider("openrouter")).toBe(true);
		expect(isPaidRouteProvider("gw")).toBe(false);
		expect(isPaidRouteProvider("xai-oauth")).toBe(false);
		expect(isPaidRouteProvider("anthropic")).toBe(false);
	});

	it("counts calls and cost on paid providers only, per provider", () => {
		const spend = paidRouteSpend([
			call("xai-oauth", 0),
			call("openrouter", 0.02),
			call("openrouter", 0.03),
			call("vercel-ai-gateway", 0.1),
			call("gw", 0.5),
		]);
		expect(spend.calls).toBe(3);
		expect(spend.cost).toBeCloseTo(0.15, 9);
		expect(spend.byProvider).toEqual({
			openrouter: { calls: 2, cost: expect.closeTo(0.05, 9) },
			"vercel-ai-gateway": { calls: 1, cost: expect.closeTo(0.1, 9) },
		});
	});

	it("recognises a paid route behind a gateway by the head of the model id", () => {
		expect(isPaidRouteModel({ provider: "openrouter", id: "z-ai/glm-4.7" })).toBe(true);
		expect(isPaidRouteModel({ provider: "gw", id: "vercel-ai-gateway/openai/gpt-5.2" })).toBe(true);
		expect(isPaidRouteModel({ provider: "gw", id: "xai-oauth/grok-4.7" })).toBe(false);
		expect(isPaidRouteModel({ provider: "xai-oauth", id: "grok-4.7" })).toBe(false);
	});

	it("reports nothing for a session with no paid calls", () => {
		const spend = paidRouteSpend([call("gw", 0.4), call("anthropic", 0)]);
		expect(spend.calls).toBe(0);
		expect(formatPaidRouteSpend(spend)).toBeUndefined();
	});

	it("formats a one-line summary with the providers named", () => {
		const text = formatPaidRouteSpend(paidRouteSpend([call("openrouter", 0.05), call("vercel-ai-gateway", 0.1)]));
		expect(text).toBe("Paid routes: 2 calls, $0.1500 (openrouter 1 / $0.0500, vercel-ai-gateway 1 / $0.1000)");
	});
});
