import * as path from "node:path";
import { describe, expect, it, vi } from "bun:test";
import type { ThinkingLevel as AgentThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model, ProviderSessionState, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { AUTO_THINKING } from "../thinking/levels";
import type { ThinkingLevelCeiling } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import { ModelControls, type ModelControlsHost, resolveRoleModelCycle, serviceTierForModel } from "./model-controls";
import { TEMPORARY_MODEL_CHANGE_ROLE } from "./session-entries";
import { SessionManager } from "./session-manager";
import { cfgDefaultThinkingLevel } from "./settings";
import {
	bundled,
	HAIKU,
	MINI,
	retrySettings,
	scriptedAgent,
	sel,
	SONNET,
	useRetryFallbackHarness,
} from "../../test/helpers/retry-fallback-harness";

const freeCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const fireworks = buildModel({
	name: "gpt-oss-120b",
	id: "gpt-oss-120b",
	api: "openai-completions",
	provider: "fireworks",
	baseUrl: "https://api.fireworks.ai/inference/v1",
	input: ["text"],
	cost: freeCost,
	reasoning: true,
	contextWindow: 128_000,
	maxTokens: 64_000,
});

interface ControlsOptions {
	model?: Model<Api>;
	roles?: Readonly<Record<string, string>>;
	settings?: Readonly<Record<string, unknown>>;
	modelRole?: string | null;
	thinkingLevel?: ConfiguredThinkingLevel;
	thinkingLevelCeiling?: ThinkingLevelCeiling;
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: AgentThinkingLevel }>;
	serviceTierByFamily?: ServiceTierByFamily;
	registry?: ModelRegistry;
	sessionManager?: SessionManager;
}

describe("model controls", () => {
	const h = useRetryFallbackHarness();

	function createControls(options: ControlsOptions = {}) {
		const initial = options.model ?? bundled(SONNET);
		const settings = retrySettings(options.settings ?? {}, options.roles ?? {});
		const sessionManager = options.sessionManager ?? SessionManager.inMemory();
		const scripted = scriptedAgent(initial);
		let current: Model<Api> | undefined = initial;
		const events: AgentSessionEvent[] = [];
		const calls = { syncAfterModelChange: 0, clearRetry: 0, clearCacheKey: 0 };
		const host: ModelControlsHost = {
			agent: scripted.agent,
			settings,
			modelRegistry: options.registry ?? h.registry,
			sessionManager,
			providerSessionState: new Map<string, ProviderSessionState>(),
			model: () => current,
			sessionId: () => sessionManager.getSessionId(),
			promptGeneration: () => 1,
			resolveActiveEditMode: () => "sloppy",
			syncAfterModelChange: async () => {
				calls.syncAfterModelChange++;
			},
			setModelWithProviderSessionReset: async model => {
				current = model;
			},
			clearActiveRetryFallback: () => {
				calls.clearRetry++;
			},
			clearInheritedProviderPromptCacheKey: () => {
				calls.clearCacheKey++;
			},
			magicKeywordEnabled: () => false,
			emit: event => {
				events.push(event);
			},
			emitSessionEvent: async () => {},
		};
		const controls = new ModelControls(host, {
			scopedModels: options.scopedModels,
			modelRole: options.modelRole,
			thinkingLevel: options.thinkingLevel,
			thinkingLevelCeiling: options.thinkingLevelCeiling,
			serviceTierByFamily: options.serviceTierByFamily,
		});
		return {
			controls,
			host,
			settings,
			sessionManager,
			events,
			calls,
			current: () => current,
			setCurrent: (model: Model<Api> | undefined) => {
				current = model;
			},
		};
	}

	describe("resolveRoleModelCycle", () => {
		const sonnet = bundled(SONNET);
		const haiku = bundled(HAIKU);
		const mini = bundled(MINI);

		it("returns undefined without an active model or available models", () => {
			const settings = retrySettings({}, { slow: HAIKU });
			expect(resolveRoleModelCycle(settings, [], sonnet, undefined, ["slow"])).toBeUndefined();
			expect(resolveRoleModelCycle(settings, [sonnet], undefined, undefined, ["slow"])).toBeUndefined();
		});

		it("resolves only configured available roles in the requested order with their thinking selectors", () => {
			const settings = retrySettings({}, { slow: `${HAIKU}:high`, smol: MINI });
			const cycle = resolveRoleModelCycle(settings, [sonnet, haiku, mini], sonnet, undefined, [
				"smol",
				"missing",
				"slow",
				"default",
			]);
			expect(cycle?.models.map(entry => entry.role)).toEqual(["smol", "slow", "default"]);
			expect(cycle?.models.map(entry => sel(entry.model))).toEqual([MINI, HAIKU, SONNET]);
			expect(cycle?.models[1]).toMatchObject({ explicitThinkingLevel: true, thinkingLevel: Effort.High });
		});

		it("trusts a recorded role only while its model is still active", () => {
			const settings = retrySettings({}, { slow: HAIKU });
			const available = [sonnet, haiku];

			// The recorded role resolves to HAIKU, but the session moved to SONNET (the implicit default).
			expect(resolveRoleModelCycle(settings, available, sonnet, "slow", ["slow", "default"])).toMatchObject({
				currentIndex: 1,
			});
			// Still matching: the recorded role slot wins.
			expect(resolveRoleModelCycle(settings, available, haiku, "slow", ["slow", "default"])).toMatchObject({
				currentIndex: 0,
			});
		});

		it("falls back to the first resolved role when no role matches the active model", () => {
			const settings = retrySettings({}, { slow: HAIKU });
			expect(resolveRoleModelCycle(settings, [sonnet, haiku], sonnet, undefined, ["slow"])).toMatchObject({
				currentIndex: 0,
			});
		});
	});

	describe("serviceTierForModel", () => {
		it("maps Fireworks priority only for non-fast models while the provider tier is priority", () => {
			const priority = retrySettings({ "providers.fireworksTier": "priority" });
			const standard = retrySettings({ "providers.fireworksTier": "standard" });
			expect(serviceTierForModel(priority, fireworks, { anthropic: "priority" })).toBe("priority");
			expect(serviceTierForModel(standard, fireworks, { anthropic: "priority" })).toBeUndefined();
			expect(serviceTierForModel(priority, { ...fireworks, id: "gpt-oss-120b-fast" }, {})).toBeUndefined();
		});

		it("delegates non-Fireworks models to their family tier entry", () => {
			const settings = retrySettings();
			expect(serviceTierForModel(settings, bundled(SONNET), { anthropic: "priority" })).toBe("priority");
			expect(serviceTierForModel(settings, bundled(SONNET), {})).toBeUndefined();
			expect(serviceTierForModel(settings, bundled(MINI), { openai: "flex" })).toBe("flex");
		});
	});

	describe("thinking levels", () => {
		it("clamps the initial selection to the per-session effort ceiling", () => {
			const { controls } = createControls({
				model: bundled(SONNET),
				thinkingLevel: Effort.High,
				thinkingLevelCeiling: Effort.Low,
			});
			expect(controls.thinkingLevel).toBe(Effort.Low);
			expect(controls.configuredThinkingLevel()).toBe(Effort.Low);
			expect(controls.thinkingLevelCeilingFor(bundled(SONNET))).toBe(Effort.Low);
		});

		it("lists off, auto, and the model's supported efforts for selection", () => {
			const sonnet = bundled(SONNET);
			const supported = getSupportedEfforts(sonnet);
			expect(supported.length).toBeGreaterThan(0);
			const { controls } = createControls({ model: sonnet, thinkingLevel: ThinkingLevel.Off });
			expect(controls.getAvailableEffortSelectors()).toEqual([ThinkingLevel.Off, AUTO_THINKING, ...supported]);

			expect(controls.cycleThinkingLevel()).toBe(AUTO_THINKING);
			expect(controls.isAutoThinking).toBe(true);
			expect(controls.configuredThinkingLevel()).toBe(AUTO_THINKING);

			expect(controls.cycleThinkingLevel()).toBe(supported[0]);
			expect(controls.isAutoThinking).toBe(false);
			expect(controls.configuredThinkingLevel()).toBe(supported[0]);
		});

		it("offers no selectors and cycles nowhere for a non-reasoning model", () => {
			const nonReasoning = { ...bundled(SONNET), reasoning: false, thinking: undefined };
			const { controls } = createControls({ model: nonReasoning });
			expect(controls.getAvailableEffortSelectors()).toEqual([]);
			expect(controls.cycleThinkingLevel()).toBeUndefined();
		});

		it("records entering and leaving auto in the session and persists an explicit level", () => {
			const { controls, sessionManager, settings, events } = createControls({ model: bundled(SONNET) });
			controls.setThinkingLevel(AUTO_THINKING, true);
			expect(controls.isAutoThinking).toBe(true);
			expect(controls.configuredThinkingLevel()).toBe(AUTO_THINKING);
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(AUTO_THINKING);
			const autoEntry = sessionManager
				.getBranch()
				.findLast(entry => entry.type === "thinking_level_change");
			expect(autoEntry).toMatchObject({ type: "thinking_level_change", configured: AUTO_THINKING });
			expect(autoEntry && "thinkingLevel" in autoEntry ? autoEntry.thinkingLevel : undefined).not.toBeNull();
			expect(events.at(-1)).toMatchObject({ type: "thinking_level_changed", configured: AUTO_THINKING });

			controls.setThinkingLevel(Effort.Low, true);
			expect(controls.isAutoThinking).toBe(false);
			expect(controls.configuredThinkingLevel()).toBe(Effort.Low);
			expect(cfgDefaultThinkingLevel.get(settings)).toBe(Effort.Low);
			expect(sessionManager.getBranch().at(-1)).toMatchObject({
				type: "thinking_level_change",
				thinkingLevel: Effort.Low,
				configured: Effort.Low,
			});
			expect(events.at(-1)).toMatchObject({ type: "thinking_level_changed", thinkingLevel: Effort.Low });
		});
	});

	describe("model scope and service tiers", () => {
		it("filters scoped models by disabled providers and accepts a re-pushed scope", () => {
			const { controls } = createControls({
				scopedModels: [{ model: bundled(SONNET) }, { model: bundled(MINI) }],
				settings: { disabledProviders: ["openai"] },
			});
			expect(controls.scopedModels.map(entry => sel(entry.model))).toEqual([SONNET]);
			controls.setScopedModels([{ model: bundled(HAIKU) }]);
			expect(controls.scopedModels.map(entry => sel(entry.model))).toEqual([HAIKU]);
		});

		it("toggles Anthropic fast mode through the session tier entry", () => {
			const { controls, sessionManager } = createControls({ model: bundled(SONNET) });
			expect(controls.serviceTierEntry()).toBeNull();
			expect(controls.setFastMode(true)).toBe(true);
			expect(controls.serviceTierByFamily).toEqual({ anthropic: "priority" });
			expect(controls.isFastModeEnabled()).toBe(true);
			expect(controls.isFastModeActive()).toBe(true);
			expect(controls.effectiveServiceTier()).toBe("priority");
			expect(sessionManager.getBranch().at(-1)).toMatchObject({
				type: "service_tier_change",
				serviceTier: { anthropic: "priority" },
			});

			expect(controls.toggleFastMode()).toBe(false);
			expect(controls.serviceTierByFamily).toEqual({});
			expect(controls.isFastModeEnabled()).toBe(false);
		});

		it("marks a withheld tier inactive only for the active model's family", () => {
			const { controls } = createControls({
				model: bundled(SONNET),
				serviceTierByFamily: { anthropic: "priority" },
			});
			expect(controls.isFastModeActive()).toBe(true);
			expect(controls.noteServiceTierWithheld(bundled(SONNET), true)).toBe(true);
			expect(controls.isFastModeEnabled()).toBe(true);
			expect(controls.isFastModeActive()).toBe(false);
			expect(controls.noteServiceTierWithheld(bundled(SONNET), true)).toBe(false);
			expect(controls.noteServiceTierWithheld(bundled(SONNET), false)).toBe(true);
			expect(controls.isFastModeActive()).toBe(true);
		});

		it("enables Ultrafast only on an OpenAI-family model that supports it", () => {
			const { controls } = createControls({ model: bundled(MINI) });
			expect(controls.setUltrafastMode(true)).toBe(true);
			expect(controls.serviceTierByFamily).toEqual({ openai: "ultrafast" });
			expect(controls.isUltrafastModeEnabled()).toBe(true);
			expect(controls.isFastModeActive()).toBe(true);
			expect(controls.effectiveServiceTier()).toBe("ultrafast");

			const anthropic = createControls({ model: bundled(SONNET) });
			expect(anthropic.controls.setUltrafastMode(true)).toBe(false);
			expect(anthropic.controls.serviceTierByFamily).toEqual({});
		});

		it("skips a no-op family tier write and records a real change", () => {
			const { controls, sessionManager } = createControls({
				model: bundled(SONNET),
				serviceTierByFamily: { anthropic: "priority" },
			});
			const tierEntries = () =>
				sessionManager.getBranch().filter(entry => entry.type === "service_tier_change");
			controls.setServiceTierFamily("anthropic", "priority");
			expect(tierEntries()).toHaveLength(0);
			controls.setServiceTierFamily("anthropic", undefined);
			expect(tierEntries()).toHaveLength(1);
			expect(controls.serviceTierEntry()).toBeNull();
		});
	});

	describe("model selection and role reconciliation", () => {
		it("persists a model role and records the switch when asked", async () => {
			const { controls, settings, sessionManager, current, calls } = createControls({
				model: bundled(SONNET),
				roles: { default: SONNET },
			});
			await expect(controls.setModel(bundled(HAIKU), "default", { persist: true })).resolves.toEqual({
				switched: true,
			});
			expect(sel(current()!)).toBe(HAIKU);
			expect(settings.getModelRole("default")).toBe(HAIKU);
			expect(calls.syncAfterModelChange).toBe(1);
			expect(sessionManager.getBranch().findLast(entry => entry.type === "model_change")).toMatchObject({
				type: "model_change",
				model: HAIKU,
				role: "default",
			});
		});

		it("switches temporarily with a user-selected effort, without persisting the role", async () => {
			const { controls, settings, sessionManager, current } = createControls({
				model: bundled(SONNET),
				roles: { slow: SONNET },
				modelRole: "slow",
			});
			await expect(controls.setModelTemporary(bundled(HAIKU), Effort.High)).resolves.toBe(true);
			expect(sel(current()!)).toBe(HAIKU);
			expect(controls.thinkingLevel).toBe(Effort.High);
			expect(settings.getModelRole("slow")).toBe(SONNET);
			expect(sessionManager.getBranch().findLast(entry => entry.type === "model_change")).toMatchObject({
				type: "model_change",
				model: HAIKU,
				role: TEMPORARY_MODEL_CHANGE_ROLE,
			});
			expect(
				sessionManager
					.getBranch()
					.findLast(entry => entry.type === "custom" && entry.customType === "model-role-binding"),
			).toMatchObject({ type: "custom", customType: "model-role-binding", data: { role: null } });
		});

		it("returns false without switching when a temporary selection is superseded", async () => {
			const { controls, current, calls } = createControls({ model: bundled(SONNET) });
			await expect(
				controls.setModelTemporary(bundled(HAIKU), undefined, undefined, "explicit", () => false),
			).resolves.toBe(false);
			expect(sel(current()!)).toBe(SONNET);
			expect(calls.syncAfterModelChange).toBe(0);
		});

		it("reloads a stale registry before resolving a newly added role model", async () => {
			const modelsPath = path.join(h.tempDir.path(), "late-models.yml");
			const registry = new ModelRegistry(h.authStorage, modelsPath);
			h.registry = registry;
			const { controls, settings, current } = createControls({
				model: bundled(SONNET),
				roles: { slow: HAIKU },
				modelRole: "slow",
				registry,
			});
			await Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						gw: {
							baseUrl: "http://127.0.0.1:1/v1",
							apiKey: "test-key",
							api: "openai-completions",
							models: [{ id: "added-later" }],
						},
					},
				}),
			);
			settings.setModelRole("slow", "gw/added-later");
			await controls.reconcileRole();
			expect(sel(current()!)).toBe("gw/added-later");
		});

		it("refreshes the registry before rejecting an unavailable role and keeps the active model", async () => {
			const registry = h.registry;
			const { controls, settings, current } = createControls({
				model: bundled(SONNET),
				roles: { slow: SONNET },
				modelRole: "slow",
				registry,
			});
			settings.setModelRole("slow", "missing/nonexistent");
			const refresh = vi.spyOn(registry, "refreshIfStale");
			await expect(controls.reconcileRole()).rejects.toThrow("Model role @slow is unavailable");
			expect(refresh).toHaveBeenCalledTimes(1);
			expect(sel(current()!)).toBe(SONNET);
		});
	});
});
