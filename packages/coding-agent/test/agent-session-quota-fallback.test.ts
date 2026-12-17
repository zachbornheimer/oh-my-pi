import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import {
	applied,
	type FallbackSetup,
	type RetryFallbackHarness,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";
import { healthyUsage, reserveUsage, stubUsageHealth } from "./helpers/retry-fallback-fixtures";

const HOUR = 3_600_000;
const GW_ANTHROPIC_SONNET = "gw/anthropic/claude-sonnet-5-5";
const GW_ANTHROPIC_FABLE = "gw/anthropic/claude-fable-5-2";
const GW_CODEX = "gw/openai-codex/gpt-6.1-sol";
const GW_XAI = "gw/xai-oauth/grok-4.7";
const GROUPS = { anthropic: "gw/anthropic", codex: "gw/openai-codex", xai: "gw/xai-oauth" };

const usageLimit = (resetInMs: number) => ({
	throw: `429 quota exceeded for this account retry-after=${Math.round(resetInMs / 1000)}`,
});

/** One gateway provider fronting three upstream keys, named in the first segment of each model id. */
function gatewayRegistry(h: RetryFallbackHarness): ModelRegistry {
	const modelsPath = path.join(h.tempDir.path(), "models-gw.yml");
	const model = (id: string) => ({ id, name: id, input: ["text"], contextWindow: 200_000, maxTokens: 8_192 });
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				gw: {
					baseUrl: "http://gateway.invalid/v1",
					apiKey: "gw-test-key",
					api: "openai-completions",
					models: [
						"anthropic/claude-sonnet-5-5",
						"anthropic/claude-fable-5-2",
						"openai-codex/gpt-6.1-sol",
						"xai-oauth/grok-4.7",
					].map(model),
				},
			},
		}),
	);
	return new ModelRegistry(h.authStorage, modelsPath);
}

describe("quota-aware retry fallback", () => {
	const h = useRetryFallbackHarness();
	const gateway = { "retry.quotaGateways": ["gw"], "retry.maxDelayMs": 100 };

	/** A session on gateway model `model` (an id under provider `gw`), its default role pinned to it. */
	function gwSession(registry: ModelRegistry, model: string, setup: Omit<FallbackSetup, "model" | "roles">) {
		h.registry = registry;
		const live = registry.find("gw", model);
		if (!live) throw new Error(`gateway model not registered: ${model}`);
		return h.fallback({ ...setup, model: live, roles: { default: `gw/${model}` } });
	}

	it("skips every chain entry on an exhausted key and remembers the key for later sessions", async () => {
		const registry = gatewayRegistry(h);
		const first = gwSession(registry, "anthropic/claude-sonnet-5-5", {
			chains: [GW_ANTHROPIC_FABLE, GW_CODEX],
			settings: gateway,
			respond: { [GW_ANTHROPIC_SONNET]: [usageLimit(5 * HOUR)] },
		});

		await turn(first.session, "Hit the anthropic key's limit");

		// Fable spends the same key as Sonnet, so the walk goes straight to the next key.
		expect(first.requested).toEqual([GW_ANTHROPIC_SONNET, GW_CODEX]);
		expect(first.events("retry_fallback_applied")).toEqual([
			applied(GW_ANTHROPIC_SONNET, GW_CODEX, "default", "quota exceeded"),
		]);
		expect(registry.quotaBlocks.get(GROUPS.anthropic)).toMatchObject({ authoritative: true });

		// A second session starting on the blocked key moves off it before sending a single request to it.
		const second = gwSession(registry, "anthropic/claude-fable-5-2", {
			chains: [GW_ANTHROPIC_SONNET, GW_XAI],
			settings: { ...gateway, "retry.usageAwareFallback": true, "retry.usageReservePolicy": "auto" },
		});
		await turn(second.session, "Start on a key already known to be exhausted");

		expect(second.requested).toEqual([GW_XAI]);
		expect(second.events("retry_fallback_applied")).toEqual([
			applied(GW_ANTHROPIC_FABLE, GW_XAI, "default", "Usage limit on gw/anthropic"),
		]);
	});

	it("falls back to a reserve key when the primary key is blocked and every other key sits inside its reserve", async () => {
		const registry = gatewayRegistry(h);
		registry.quotaBlocks.block(GROUPS.anthropic, Date.now() + HOUR, { authoritative: true, reason: "daily limit" });
		stubUsageHealth(registry, (_provider, modelId) =>
			modelId === "xai-oauth/grok-4.7" ? reserveUsage() : healthyUsage(),
		);
		const run = gwSession(registry, "anthropic/claude-sonnet-5-5", {
			chains: [GW_ANTHROPIC_FABLE, GW_XAI],
			settings: { ...gateway, "retry.usageAwareFallback": true, "retry.usageReservePolicy": "auto" },
		});

		await turn(run.session, "Move off a blocked key even when the next key is at reserve");

		expect(run.requested).toEqual([GW_XAI]);
		expect(sel(run.session.model!)).toBe(GW_XAI);
	});

	it("remembers nothing about a key when the provider is not declared a gateway", async () => {
		const registry = gatewayRegistry(h);
		const run = gwSession(registry, "anthropic/claude-sonnet-5-5", {
			chains: [GW_ANTHROPIC_FABLE],
			settings: { "retry.maxDelayMs": 100 },
			respond: { [GW_ANTHROPIC_SONNET]: [usageLimit(5 * HOUR)] },
		});

		await turn(run.session, "Whole provider is one key");

		// Without `retry.quotaGateways` the provider keeps its per-model handling: no key-wide block is recorded,
		// so the same-key sibling is still tried (the pre-existing behaviour, left untouched).
		expect(run.requested).toEqual([GW_ANTHROPIC_SONNET, GW_ANTHROPIC_FABLE]);
		expect(registry.quotaBlocks.get("gw")).toBeUndefined();
		expect(registry.quotaBlocks.get(GROUPS.anthropic)).toBeUndefined();
	});

	it("waits for the soonest chain entry to recover instead of failing, then switches to it", async () => {
		const registry = gatewayRegistry(h);
		// The codex key is known to be exhausted for one more hour; the anthropic key will be out for five.
		registry.quotaBlocks.block(GROUPS.codex, Date.now() + HOUR, { authoritative: true, reason: "daily limit" });
		const waitSpy = mockSchedulerWaitWithClock();
		const run = gwSession(registry, "anthropic/claude-sonnet-5-5", {
			chains: [GW_CODEX],
			settings: { ...gateway, "retry.waitForUsageReset": true },
			respond: { [GW_ANTHROPIC_SONNET]: [usageLimit(5 * HOUR)] },
		});

		await turn(run.session, "Everything is exhausted");

		expect(run.requested).toEqual([GW_ANTHROPIC_SONNET, GW_CODEX]);
		expect(sel(run.session.model!)).toBe(GW_CODEX);
		// It slept until the codex key returned (about an hour), not the five hours the anthropic key needs.
		const slept = waitSpy.mock.calls.reduce((total, call) => total + call[0], 0);
		expect(slept).toBeGreaterThanOrEqual(HOUR);
		expect(slept).toBeLessThan(2 * HOUR);
		expect(run.events("auto_retry_end")).toMatchObject([{ success: true }]);
	});

	it("still fails fast on a long wait when waiting for a reset is not enabled", async () => {
		const registry = gatewayRegistry(h);
		registry.quotaBlocks.block(GROUPS.codex, Date.now() + HOUR, { authoritative: true, reason: "daily limit" });
		mockSchedulerWaitWithClock();
		const run = gwSession(registry, "anthropic/claude-sonnet-5-5", {
			chains: [GW_CODEX],
			settings: gateway,
			respond: { [GW_ANTHROPIC_SONNET]: [usageLimit(5 * HOUR)] },
		});

		await turn(run.session, "Do not sleep for hours unasked");

		expect(run.requested).toEqual([GW_ANTHROPIC_SONNET]);
		expect(run.events("auto_retry_end")).toMatchObject([
			{ success: false, finalError: expect.stringContaining("exceeds retry.maxDelayMs") },
		]);
	});
});
