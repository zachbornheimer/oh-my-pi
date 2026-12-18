/**
 * Expand `retry.fallbackChains` entries into explicit per-provider routes.
 *
 * Every written entry keeps its position; for each provider `modelProviderOrder`
 * lists that serves the same model, the gateway route (`gw/<provider>/…`) is
 * emitted next to the provider's own route (`<provider>/…`), gateway first.
 * Runs against the user's real config and catalog, and rewrites only the
 * `fallbackChains:` block of the config file.
 */
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelProviderOrder } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { getRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";

const configPath = `${process.env.HOME}/.omp/agent/config.yml`;
const apply = Bun.argv.includes("--apply");

const settings = await Settings.init({ cwd: process.cwd() });
const authStorage = await discoverSessionAuthStorage(undefined, { settings });
const registry = new ModelRegistry(authStorage, undefined, { settings });

const providerOrder = cfgModelProviderOrder.get(settings);
const models = registry.getAll();
/** Model ids are `[provider/…]model`; the trailing segment names the model itself. */
const tail = (id: string): string => id.slice(id.lastIndexOf("/") + 1).replaceAll(".", "-").toLowerCase();

/** Catalog routes keyed by model tail: provider → native id, gateway path → id. */
const nativeByTail = new Map<string, Map<string, string>>();
const gatewayByTail = new Map<string, Map<string, string>>();
for (const model of models) {
	const tailKey = tail(model.id);
	const natives = nativeByTail.get(tailKey) ?? new Map<string, string>();
	const gateways = gatewayByTail.get(tailKey) ?? new Map<string, string>();
	if (model.provider === "gw") {
		const upstream = model.id.slice(0, model.id.indexOf("/"));
		if (!gateways.has(upstream)) gateways.set(upstream, model.id);
	} else if (!natives.has(model.provider)) natives.set(model.provider, model.id);
	nativeByTail.set(tailKey, natives);
	gatewayByTail.set(tailKey, gateways);
}

const chains = getRetryFallbackChains(settings);
const expanded = new Map<string, string[]>();
for (const [key, entries] of Object.entries(chains)) {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of entries) {
		const resolved = resolveRoutedModelSelector(registry, entry);
		if (seen.has(entry)) continue;
		seen.add(entry);
		out.push(entry);
		if (!resolved) continue;
		const suffix = resolved.thinkingLevel ? `:${resolved.thinkingLevel}` : "";
		const tailKey = tail(resolved.model.id);
		for (const provider of providerOrder) {
			if (provider === "gw" || provider === resolved.model.provider) continue;
			const gatewayId = gatewayByTail.get(tailKey)?.get(provider);
			const route = `${provider}/${nativeByTail.get(tailKey)?.get(provider) ?? ""}${suffix}`;
			const mirror = gatewayId ? `gw/${gatewayId}${suffix}` : undefined;
			for (const candidate of [mirror, nativeByTail.get(tailKey)?.has(provider) ? route : undefined]) {
				if (!candidate || seen.has(candidate)) continue;
				seen.add(candidate);
				out.push(candidate);
			}
		}
	}
	expanded.set(key, out);
}

const before = Object.values(chains).reduce((total, entries) => total + entries.length, 0);
const after = [...expanded.values()].reduce((total, entries) => total + entries.length, 0);
console.log(`keys ${expanded.size}: ${before} → ${after} entries`);
for (const [key, entries] of expanded) {
	console.log(`  ${key}: ${chains[key as keyof typeof chains]?.length ?? 0} → ${entries.length}`);
}
console.log(`\ndefault after:\n${(expanded.get("default") ?? []).map(entry => `      - ${entry}`).join("\n")}`);

if (!apply) {
	console.log("\ndry run; pass --apply to rewrite");
	process.exit(0);
}

// ── Rewrite only the fallbackChains block ──────────────────────────────
const lines = (await Bun.file(configPath).text()).split("\n");
const start = lines.findIndex(line => line === "  fallbackChains:");
if (start < 0) throw new Error("fallbackChains block not found");
let end = start + 1;
while (end < lines.length && !(lines[end].trim() !== "" && !lines[end].startsWith(" "))) end++;

const comments = new Map<string, string[]>();
for (let i = start + 1; i < end; i++) {
	const match = /^ {4}([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
	if (!match) continue;
	const collected: string[] = [];
	for (let j = i + 1; j < end && /^ {6}#/.test(lines[j]); j++) collected.push(lines[j]);
	comments.set(match[1], collected);
}

const block: string[] = [];
for (const [key, entries] of expanded) {
	block.push(`    ${key}:`);
	for (const comment of comments.get(key) ?? []) block.push(comment);
	for (const entry of entries) block.push(`      - ${entry}`);
}
block.push("");

await Bun.write(configPath, [...lines.slice(0, start + 1), ...block, ...lines.slice(end)].join("\n"));
console.log("config rewritten");
