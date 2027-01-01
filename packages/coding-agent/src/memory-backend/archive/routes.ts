/**
 * How the `archive` backend reaches a model: a role and its fallback chain, narrowed to the models the caller can use,
 * resolved through the session's model registry, so an auth gateway serves them and no provider key is read here.
 */

import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { parseModelString } from "../../config/model-selector";
import type { Settings } from "../../config/settings";
import { getRetryFallbackChains } from "../../session/retry-fallback-chains";

/** What a route is resolved from; `AgentSession` satisfies it. */
export interface ArchiveModelHost {
	readonly settings: Settings;
	readonly modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		getApiKeyForProvider(provider: string): Promise<string | undefined>;
	};
}

/** The configured routes of `role` that name a `usable` model, in fallback order; `defaultRoute` when none does. */
export function archiveRoutes(settings: Settings, role: string, usable: RegExp, defaultRoute: string): string[] {
	const primary = settings.getModelRoles()[role];
	const configured = [...(primary ? [primary] : []), ...(getRetryFallbackChains(settings)[role] ?? [])];
	const matching = configured.filter(selector => usable.test(selector));
	return matching.length === 0 ? [defaultRoute] : [...new Set(matching)];
}

/** The catalog model and credential behind `route`, or why this host cannot use it. */
export async function archiveModel(
	host: ArchiveModelHost,
	route: string,
): Promise<{ model: Model<Api>; apiKey: string } | string> {
	const selector = parseModelString(route);
	const model = selector && host.modelRegistry.find(selector.provider, selector.id);
	if (!model) return "not in the model catalog";
	const apiKey = await host.modelRegistry.getApiKeyForProvider(model.provider);
	return apiKey ? { model, apiKey } : "no credential";
}

/** `run` against each route in order until one answers; throws every route's failure when none does. */
export async function firstArchiveRoute<T>(
	host: ArchiveModelHost,
	routes: readonly string[],
	signal: AbortSignal,
	run: (model: Model<Api>, apiKey: string) => Promise<T>,
): Promise<T> {
	const failures: string[] = [];
	for (const route of routes) {
		const found = await archiveModel(host, route);
		if (typeof found === "string") {
			failures.push(`${route}: ${found}`);
			continue;
		}
		try {
			return await run(found.model, found.apiKey);
		} catch (error) {
			if (signal.aborted) throw error;
			failures.push(`${route}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	throw new Error(`no route answered (${failures.join("; ")})`);
}
