/** Audit that every configured fallback-chain entry resolves on its own as a literal route. */
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { getRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";

const settings = await Settings.init({ cwd: process.cwd() });
const authStorage = await discoverSessionAuthStorage(undefined, { settings });
const registry = new ModelRegistry(authStorage, undefined, { settings });
const chains = getRetryFallbackChains(settings);

const unresolved: string[] = [];
const providers = new Map<string, number>();
let total = 0;
for (const [key, entries] of Object.entries(chains)) {
	for (const entry of entries) {
		total++;
		const resolved = resolveRoutedModelSelector(registry, entry);
		if (!resolved) unresolved.push(`${key}: ${entry}`);
		else providers.set(resolved.model.provider, (providers.get(resolved.model.provider) ?? 0) + 1);
	}
}

console.log(`entries ${total}; unresolved ${unresolved.length}`);
for (const line of unresolved) console.log("  UNRESOLVED", line);
console.log(
	"routes per provider:",
	[...providers]
		.sort((a, b) => b[1] - a[1])
		.map(([provider, count]) => `${provider}=${count}`)
		.join(" "),
);
