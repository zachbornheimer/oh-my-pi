import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgModelProviderMirrors, cfgModelProviderOrder, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";

const settings = await Settings.init({ cwd: process.cwd() });
const authStorage = await discoverSessionAuthStorage(undefined, { settings });
const registry = new ModelRegistry(authStorage, undefined, { settings });

const providerOrder = cfgModelProviderOrder.get(settings);
const mirrorProviders = cfgModelProviderMirrors.get(settings);
const chains = getRetryFallbackChains(settings);
console.log("providerOrder:", providerOrder, "mirrors:", mirrorProviders);
console.log("chain keys:", Object.keys(chains).length);

for (const model of registry.getAll()) {
	if (model.provider === "gw" && model.id === "anthropic/claude-sonnet-5-5") {
		console.log("gateway model found:", model.provider, model.id);
	}
}

const liveSelector = cfgModelRoles.get(settings).default ?? "gw/anthropic/claude-sonnet-5-5";
const resolved = resolveRoutedModelSelector(registry, liveSelector);
const live = resolved?.model;
console.log("live selector:", liveSelector, "→", live ? `${live.provider}/${live.id}` : "unresolved");
if (!live) process.exit(1);

const context = {
	chains,
	getModelRole: (role: string) => cfgModelRoles.get(settings)[role],
	modelLookup: registry,
	providerOrder,
	mirrorProviders,
};
const candidates = findRetryFallbackCandidates(context, "default", `${live.provider}/${live.id}`, live, {
	allowMissingPrimary: true,
});
console.log(`effective 'default' chain (${candidates.length}):`);
for (const candidate of candidates.slice(0, 24)) console.log("  ", candidate.raw);
