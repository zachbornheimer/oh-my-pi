import type { Api, AssistantMessage, Model } from "../types";

/**
 * An error turn that still records what the provider billed.
 * `usage` is the usage already reported for the failed attempt; without it the
 * turn records zero usage, which is what a request that never reached the
 * provider actually cost.
 */
export function createProviderErrorMessage(
	model: Model<Api>,
	err: unknown,
	usage?: AssistantMessage["usage"],
) {
	const errorMessage = err instanceof Error ? err.message : String(err);
	return {
		role: "assistant" as const,
		content: [],
		errorMessage,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error" as const,
		timestamp: Date.now(),
	};
}
