import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveProviderModelReference, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	findRetryFallbackCandidates,
	type RetryFallbackModelLookup,
	type RetryFallbackResolutionContext,
	validateRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";

const anthropicSonnet = getBundledModel("anthropic", "claude-sonnet-5-5");
const xaiGrok = getBundledModel("xai-oauth", "grok-4.7");
if (!anthropicSonnet || !xaiGrok) throw new Error("Expected bundled Anthropic and xAI test models");

const gatewaySonnet: Model = { ...anthropicSonnet, provider: "gw", id: "anthropic/claude-sonnet-5-5" };
const openrouterSonnet: Model = { ...anthropicSonnet, provider: "openrouter", id: "anthropic/claude-sonnet-5-5" };
const pool = [gatewaySonnet, anthropicSonnet, openrouterSonnet, xaiGrok];

/** Model lookup with the provider slices and full catalog `validateRetryFallbackChains` reads. */
interface TestRegistry extends RetryFallbackModelLookup {
	getProviderModels(provider: string): Model[];
	getAll(): Model[];
}

function lookup(models: Model[]): TestRegistry {
	return {
		find: (provider, id) => resolveProviderModelReference(provider, id, models),
		hasProvider: provider => models.some(model => model.provider === provider),
		getProviderModels: provider => models.filter(model => model.provider === provider),
		getAll: () => models,
	};
}

function createContext(
	chains: RetryFallbackResolutionContext["chains"],
	roles: Record<string, string> = {},
): RetryFallbackResolutionContext {
	return {
		chains,
		getModelRole: role => roles[role],
		modelLookup: lookup(pool),
		providerOrder: ["gw", "anthropic", "openrouter", "xai-oauth"],
		mirrorProviders: ["gw"],
	};
}

describe("retry fallback provider-order expansion", () => {
	it("tries a gateway entry through the gateway, then its own provider, then the rest", () => {
		const context = createContext({ default: ["gw/anthropic/claude-sonnet-5-5"] });
		expect(
			findRetryFallbackCandidates(context, "default", "gw/anthropic/claude-sonnet-5-5", gatewaySonnet, {
				allowMissingPrimary: true,
			}).map(candidate => candidate.raw),
		).toEqual(["anthropic/claude-sonnet-5-5", "openrouter/anthropic/claude-sonnet-5-5"]);
	});

	it("expands a bare model id across the listed providers, mirror first", () => {
		const context = createContext({ default: ["claude-sonnet-5-5"] });
		expect(
			findRetryFallbackCandidates(context, "default", "anthropic/claude-sonnet-5-5", anthropicSonnet, {
				allowMissingPrimary: true,
			}).map(candidate => candidate.raw),
		).toEqual(["gw/anthropic/claude-sonnet-5-5", "openrouter/anthropic/claude-sonnet-5-5"]);
	});

	it("keeps written entries in place and omits providers that lack the model", () => {
		const context = createContext({ default: ["gw/anthropic/claude-sonnet-5-5", "grok-4.7"] });
		expect(
			findRetryFallbackCandidates(context, "default", "openrouter/anthropic/claude-sonnet-5-5", openrouterSonnet, {
				allowMissingPrimary: true,
			}).map(candidate => candidate.raw),
		).toEqual(["gw/anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "xai-oauth/grok-4.7"]);
	});

	it("leaves entries alone when no provider order is configured", () => {
		const context = createContext({ default: ["gw/anthropic/claude-sonnet-5-5"] });
		delete context.providerOrder;
		delete context.mirrorProviders;
		expect(
			findRetryFallbackCandidates(context, "default", "gw/anthropic/claude-sonnet-5-5", gatewaySonnet, {
				allowMissingPrimary: true,
			}),
		).toEqual([]);
	});

	it("expands role chain entries for the first-available pick", () => {
		const settings = Settings.isolated({
			modelProviderOrder: ["gw", "anthropic", "openrouter"],
			modelProviderMirrors: ["gw"],
			"retry.fallbackChains": { task: ["gw/anthropic/claude-sonnet-5-5"] },
		});
		const candidates = resolveRoleChain("task", settings, pool);
		expect(candidates.map(candidate => `${candidate.model.provider}/${candidate.model.id}`)).toEqual([
			"gw/anthropic/claude-sonnet-5-5",
			"anthropic/claude-sonnet-5-5",
			"openrouter/anthropic/claude-sonnet-5-5",
		]);
		expect(candidates.map(candidate => candidate.explicit)).toEqual([true, false, false]);
	});
});

describe("retry fallback provider-order validation", () => {
	it("accepts a bare model id served by a configured provider", () => {
		const settings = Settings.isolated({
			modelProviderOrder: ["gw", "anthropic"],
			modelProviderMirrors: ["gw"],
			"retry.fallbackChains": { default: ["gw/anthropic/claude-sonnet-5-5", "claude-sonnet-5-5"] },
		});
		const warnings: string[] = [];

		validateRetryFallbackChains(settings, lookup([gatewaySonnet, anthropicSonnet]), warning =>
			warnings.push(warning),
		);

		expect(warnings).toEqual([]);
	});

	it("warns when no configured provider serves a bare model id", () => {
		const settings = Settings.isolated({
			modelProviderOrder: ["gw", "anthropic"],
			"retry.fallbackChains": { default: ["claude-nonexistent-9"] },
		});
		const warnings: string[] = [];

		validateRetryFallbackChains(settings, lookup([anthropicSonnet]), warning => warnings.push(warning));

		expect(warnings).toEqual([
			"Fallback chain for role 'default' names a model no configured provider serves: claude-nonexistent-9",
		]);
	});
});
