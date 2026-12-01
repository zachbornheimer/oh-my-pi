import type { Usage } from "@oh-my-pi/pi-ai";

/** Providers billed per token, as opposed to a subscription quota the user has already paid for. */
const PAID_ROUTE_PROVIDERS: Record<string, true> = {
	"vercel-ai-gateway": true,
	openrouter: true,
};

export function isPaidRouteProvider(provider: string): boolean {
	return Object.hasOwn(PAID_ROUTE_PROVIDERS, provider);
}

/** Calls and cost of one session on paid routes. */
export interface PaidRouteSpend {
	calls: number;
	cost: number;
	byProvider: Record<string, { calls: number; cost: number }>;
}

/** The paid-route share of a session's model calls, from each call's provider and cost. */
export function paidRouteSpend(calls: Iterable<{ provider: string; usage: Usage }>): PaidRouteSpend {
	const spend: PaidRouteSpend = { calls: 0, cost: 0, byProvider: {} };
	for (const { provider, usage } of calls) {
		if (!isPaidRouteProvider(provider)) continue;
		const cost = usage.cost.total;
		spend.calls += 1;
		spend.cost += cost;
		const entry = (spend.byProvider[provider] ??= { calls: 0, cost: 0 });
		entry.calls += 1;
		entry.cost += cost;
	}
	return spend;
}

/** One line for `/usage`, or `undefined` when the session made no paid-route call. */
export function formatPaidRouteSpend(spend: PaidRouteSpend): string | undefined {
	if (spend.calls === 0) return undefined;
	const providers = Object.entries(spend.byProvider)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([provider, entry]) => `${provider} ${entry.calls} / $${entry.cost.toFixed(4)}`)
		.join(", ");
	return `Paid routes: ${spend.calls} call${spend.calls === 1 ? "" : "s"}, $${spend.cost.toFixed(4)} (${providers})`;
}
