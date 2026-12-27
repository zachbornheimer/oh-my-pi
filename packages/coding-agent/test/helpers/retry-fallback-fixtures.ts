import * as path from "node:path";
import { expect, vi } from "bun:test";
import type { Agent, AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { fixedAdvisorTools } from "./agent-session-setup";
import type { Api, AssistantMessage, Context, FetchImpl, Message, Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ServingModel } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	account,
	bundled,
	type FallbackRun,
	type FallbackSetup,
	GPT4O,
	emptyUsage,
	HAIKU,
	FLASH,
	type Reply,
	MINI,
	type Responder,
	type RetryFallbackHarness,
	SONNET,
	sel,
	scriptedAgent,
	textStream,
	turn,
} from "./retry-fallback-harness";

// --- Shared provider error bodies -----------------------------------------------------------

export const OVERLOADED_503 = "overloaded_error: provider returned error 503";
export const RATE_LIMITED = { throw: "rate limit exceeded retry-after-ms=200" };

// --- Usage health ----------------------------------------------------------------------------

/** Usage health with one account in `state`. */
export function poolUsage(
	state: ModelUsageHealth["state"],
	accounts: ModelUsageHealth["accounts"] = [],
): ModelUsageHealth {
	return { state, accounts };
}

/** Usage health with one unselected account inside reserve. */
export function reserveUsage(): ModelUsageHealth {
	return { state: "reserve", accounts: [account(1, "reserve", { remainingFraction: 0.05 })] };
}

/** Healthy with no accounts. */
export function healthyUsage(): ModelUsageHealth {
	return { state: "healthy", accounts: [] };
}

/** A depleted pool with one depleted account. */
export function depletedUsage(): ModelUsageHealth {
	return { state: "depleted", accounts: [account(1, "depleted")] };
}

/** Report-shaped preset: one account inside reserve when `reserve`, else one healthy at 0.8 remaining. */
export function usageReport(reserve: boolean): ModelUsageHealth {
	const state = reserve ? "reserve" : "healthy";
	return { state, accounts: [account(1, state, { remainingFraction: reserve ? 0.05 : 0.8 })] };
}

export const RESERVED_SELECTED = account(1, "reserve", { selected: true, remainingFraction: 0.05 });
export const POOL_WITH_HEALTHY_SIBLING: ModelUsageHealth = {
	state: "healthy",
	accounts: [RESERVED_SELECTED, account(2, "healthy", { remainingFraction: 0.8 })],
};

export const subscriptionAtReserve: ModelUsageHealth = {
	state: "reserve",
	accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state: "reserve", remainingFraction: 0.04 }],
};

/** A healthy subscription with `spareRunwayHours` hours left before its reserve. */
export const subscriptionWithRunway = (spareRunwayHours: number): ModelUsageHealth => ({
	state: "healthy",
	accounts: [
		{
			credentialId: 1,
			credentialType: "oauth",
			selected: true,
			state: "healthy",
			remainingFraction: 0.5,
			spareRunwayHours,
		},
	],
});

/**
 * Stubs usage health for every model the walk checks: `healthOf(provider, modelId)` answers each
 * probe, `beforeReply` runs between check and answer, and the returned `checks` list records each
 * checked model id in order. Restored by the harness's `afterEach`.
 */
export function stubUsageHealth(
	registry: ModelRegistry,
	healthOf: (provider: string, modelId: string) => ModelUsageHealth,
	beforeReply?: (modelId: string) => Promise<void>,
) {
	const checks: string[] = [];
	const health = vi.spyOn(registry.authStorage.health, "model").mockImplementation(async (provider, options) => {
		const modelId = options.modelId ?? "";
		checks.push(modelId);
		await beforeReply?.(modelId);
		return healthOf(provider, modelId);
	});
	return { health, checks };
}

/** Report `depletedId` as depleted and every other model healthy; returns the model ids checked. */
export function depleteUsageOf(h: RetryFallbackHarness, depletedId: string): string[] {
	const checks: string[] = [];
	vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
		checks.push(options.modelId ?? "");
		return options.modelId === depletedId
			? { state: "depleted", accounts: [account(1, "depleted")] }
			: { state: "healthy", accounts: [] };
	});
	return checks;
}

/** Stubs pooled usage health: anthropic reports `anthropic()`; every other provider is healthy. */
export function stubAnthropicUsageHealth(registry: ModelRegistry, anthropic: () => ModelUsageHealth) {
	return vi
		.spyOn(registry.authStorage.health, "model")
		.mockImplementation(async provider => (provider === "anthropic" ? anthropic() : healthyUsage()));
}

/** A usage probe that resolves `started` when first probed and never answers until its caller aborts it. */
export function hangUsageProbeUntilAborted(registry: ModelRegistry, started: PromiseWithResolvers<void>) {
	vi.spyOn(registry.authStorage.health, "model").mockImplementation((_provider, options) => {
		started.resolve();
		const aborted = Promise.withResolvers<ModelUsageHealth>();
		options.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
		return aborted.promise;
	});
}

// --- Test clock ------------------------------------------------------------------------------

/** Freezes `Date.now`; `advance` moves the frozen clock forward. */
export function installTestClock(): { advance(ms: number): void } {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return {
		advance(ms: number) {
			now += ms;
		},
	};
}

// --- Registry worlds --------------------------------------------------------------------------

let windowedRegistry: ModelRegistry | undefined;
/**
 * Point the harness at a registry where sonnet and gpt-4o hold 1M tokens and gpt-4o-mini holds 4000
 * (promoting to gpt-4o); returns a lookup for those overridden models.
 */
export async function useWindowedRegistry(h: RetryFallbackHarness): Promise<(selector: string) => Model<Api>> {
	if (!windowedRegistry) {
		const configPath = path.join(h.tempDir.path(), "windowed-models.json");
		const providers = {
			anthropic: { modelOverrides: { "claude-sonnet-4-5": { contextWindow: 1_000_000 } } },
			openai: {
				modelOverrides: {
					"gpt-4o-mini": { contextWindow: 4000, contextPromotionTarget: GPT4O },
					"gpt-4o": { contextWindow: 1_000_000 },
				},
			},
		};
		await Bun.write(configPath, JSON.stringify({ providers }));
		windowedRegistry = new ModelRegistry(h.authStorage, configPath);
	}
	const registry = windowedRegistry;
	registry.clearSuppressedSelectors();
	h.registry = registry;
	return selector => {
		const slash = selector.indexOf("/");
		const model = registry.find(selector.slice(0, slash), selector.slice(slash + 1));
		if (!model) throw new Error(`Expected override model ${selector}`);
		return model;
	};
}

/** Runs `run` against a throwaway dir and auth DB, isolated from the shared fixture's keys and caches. */
export async function withScratchAuth(run: (dir: TempDir, auth: AuthStorage) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-fallback-scratch-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	try {
		await run(dir, auth);
	} finally {
		auth.close();
	}
}

export async function writeLitellmConfig(
	dir: TempDir,
	name: string,
	provider: Record<string, unknown>,
): Promise<string> {
	const file = path.join(dir.path(), name);
	const litellm = { baseUrl: "https://litellm.example.net/v1", api: "openai-completions", ...provider };
	await Bun.write(file, JSON.stringify({ providers: { litellm } }));
	return file;
}

type CatalogModelDefaults = "name" | "reasoning" | "input" | "cost" | "maxTokens";
/** A discovery-style catalog model: free, text-only, reasoning, 32K output unless overridden. */
export function catalogModel<TApi extends Api>(
	spec: Omit<ModelSpec<TApi>, CatalogModelDefaults> & Partial<Pick<ModelSpec<TApi>, CatalogModelDefaults>>,
): Model<TApi> {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return buildModel<TApi>({ name: spec.id, reasoning: true, input: ["text"], cost, maxTokens: 32_000, ...spec });
}

export const OLLAMA_CLOUD = { api: "ollama-chat", provider: "ollama-cloud", baseUrl: "https://ollama.com" } as const;

/** Fetch serving a ChatGPT Codex `/models` listing with one discovery-only model. */
export function codexDiscoveryFetch(slug: string): FetchImpl {
	return async input => {
		const url = String(input);
		if (!url.startsWith("https://chatgpt.com/backend-api") || !url.includes("/models")) {
			throw new Error(`Unexpected URL: ${url}`);
		}
		const model = { slug, context_window: 500_000, supported_in_api: true, input_modalities: ["text"] };
		return Response.json({ models: [model] });
	};
}

/** A Copilot base model plus its synthesized `-1m` variant, which only discovery supplies. */
export function copilotLongContextPair(baseId: string): [Model<Api>, Model<Api>] {
	const base = bundled(`github-copilot/${baseId}`);
	return [base, { ...base, id: `${baseId}-1m`, requestModelId: base.id, contextWindow: 1_050_000 }];
}

/**
 * Startup shape behind spurious Copilot `-1m` warnings: credential-scoped hydration replays a `cached` row lacking
 * an id the online refresh supplies; `publishVariant` stands in for that refresh writing the row.
 */
export async function hydrateCopilotCacheWithoutVariant(dir: TempDir, auth: AuthStorage) {
	const cachedPair = copilotLongContextPair("claude-opus-5.5");
	const laterPair = copilotLongContextPair("gpt-5.3-codex");
	auth.keys.setRuntime("github-copilot", "ghp_startup_validation_token");
	const cacheDbPath = path.join(dir.path(), "models.db");
	const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_startup_validation_token" });
	writeModelCache(cacheProviderId, Date.now(), cachedPair, true, "", cacheDbPath, [cachedPair[0]]);
	const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	await registry.hydrateCredentialScopedModelCaches();
	const allModels = [...cachedPair, ...laterPair];
	return {
		registry,
		variantSelector: `github-copilot/${laterPair[1].id}`,
		publishVariant: () =>
			writeModelCache(cacheProviderId, Date.now(), allModels, true, "", cacheDbPath, [cachedPair[0], laterPair[0]]),
	};
}

// --- Advisor worlds ---------------------------------------------------------------------------

export type AdvisorSetup = Pick<FallbackSetup, "model" | "chains" | "settings" | "roles" | "respond" | "session">;

/** A session (main agent on MINI by default) with the advisor enabled and answering through `respond`. */
export function advisorRun(h: RetryFallbackHarness, setup: AdvisorSetup) {
	const advisor = scriptedAgent(bundled(MINI), setup.respond);
	const run = h.fallback({
		model: setup.model ?? MINI,
		chains: setup.chains,
		settings: { "advisor.syncBacklog": "1", ...setup.settings },
		roles: setup.roles,
		session: { ...setup.session, advisorStreamFn: advisor.agent.streamFn },
	});
	run.session.setAdvisorEnabled(true);
	return { ...run, advisor };
}

/** Advisor whose fallback chain is checked against native-compaction replay compatibility. */
export function nativeReplayAdvisorRun(
	h: RetryFallbackHarness,
	policy: string,
	primary: Model<Api>,
	chain: Model<Api>[],
	respond: AdvisorSetup["respond"],
) {
	vi.spyOn(h.registry, "getAvailable").mockReturnValue([primary, ...chain]);
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	return advisorRun(h, {
		model: primary,
		chains: { advisor: chain.map(sel) },
		settings: { "compaction.methodOrder": policy === "remote-disabled" ? ["soft"] : ["remote", "soft"] },
		roles: { advisor: sel(primary) },
		respond,
	});
}

export function remoteCompactionDisabled(model: Model<Api>): Model<Api> {
	return { ...model, remoteCompaction: { ...model.remoteCompaction, enabled: false } };
}

/** The advisor's replayed native history appears exactly once on the Responses wire. */
export function expectSingleNativeReplay(advisor: Agent, context: Context) {
	const params = buildParams(advisor.state.model as Model<"openai-responses">, context, undefined, undefined);
	const wire = JSON.stringify(params.params.input);
	expect(wire.match(/retained-advisor-transition-decision/g)).toHaveLength(1);
	expect(wire.match(/native-advisor-transition-state/g)).toHaveLength(1);
}

export const ADVISOR_HIGH = `${SONNET}:high`;

export const ADVISOR_QUOTA_1S =
	"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";

export function readLoopAdvisorRun(h: RetryFallbackHarness, flash: Reply[]) {
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	const { tool, moves } = clockTool(frozenClock(), "read");
	const run = advisorRun(h, {
		chains: { advisor: [FLASH] },
		roles: { advisor: ADVISOR_HIGH },
		respond: { [SONNET]: [{ throw: ADVISOR_QUOTA_1S }], [FLASH]: flash },
		session: { advisorTools: fixedAdvisorTools(tool) },
	});
	return { ...run, moves };
}

export function registryOf(tools: AgentTool[]): Map<string, AgentTool> {
	return new Map(tools.map(tool => [tool.name, tool]));
}

export function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

export function clockTool(advance: (ms: number) => void, name = "wait") {
	const toolSchema = type({ ms: type("number") });
	const moves: number[] = [];
	const tool: AgentTool<typeof toolSchema, { ms: number }> = {
		name,
		label: "Wait",
		description: "Let time pass",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			advance(params.ms);
			moves.push(params.ms);
			return { content: [{ type: "text", text: `waited ${params.ms}ms` }], details: params };
		},
	};
	return { tool, moves };
}

export function finishedReply(model: Model<Api>, fields: Partial<AssistantMessage>): AssistantMessageEventStream {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...fields,
	};
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: message.stopReason === "length" ? "length" : "stop", message });
	stream.end();
	return stream;
}

export function waitCall(ms: number, name = "wait"): ToolCall {
	return { type: "toolCall", id: `${name}-${ms}`, name, arguments: { ms } };
}

export async function primedFallback(
	h: RetryFallbackHarness,
	reply: (run: FallbackRun, model: Model<Api>, advance: (ms: number) => void) => Reply,
	setup: { fallback?: string; settings?: Readonly<Record<string, unknown>>; tools?: AgentTool[] } = {},
): Promise<FallbackRun> {
	const advance = frozenClock();
	const fallback = setup.fallback ?? HAIKU;
	const run: FallbackRun = h.fallback({
		chains: [fallback],
		settings: { "retry.fallbackRevertPolicy": "cooldown-expiry", "retry.maxRetries": 1, ...setup.settings },
		agent: { state: { tools: setup.tools ?? [] } },
		session: { toolRegistry: registryOf(setup.tools ?? []) },
		respond: (model, { attempt }) => {
			if (sel(model) === SONNET) return attempt === 0 ? RATE_LIMITED : { content: ["answer"] };
			return attempt === 1 ? reply(run, model, advance) : { content: ["answer"] };
		},
	});
	await turn(run.session, "Fall back inside the primary's cooldown");
	expect(run.requested).toEqual([SONNET, fallback]);
	expect(sel(run.session.model!)).toBe(fallback);
	return run;
}

// --- Prompt worlds ----------------------------------------------------------------------------

/** SONNET→MINI fallback whose rebuilt system prompt is `render(run)`, counting rebuilds after the initial render. */
export async function promptRenderingFallback(
	h: RetryFallbackHarness,
	render: (run: FallbackRun) => string,
	setup: FallbackSetup = {},
) {
	const stats = { promptRebuilds: 0 };
	const run: FallbackRun = h.fallback({
		chains: [MINI],
		respond: { [SONNET]: { throw: OVERLOADED_503 } },
		...setup,
		session: {
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => {
				stats.promptRebuilds++;
				return { systemPrompt: [render(run)] };
			},
		},
	});
	await run.session.proposeHeadRefresh();
	stats.promptRebuilds = 0;
	return { ...run, stats };
}

export const modelPrompt = (run: FallbackRun): string => `model:${sel(run.session.model!)}`;

// --- Streams and errors -----------------------------------------------------------------------

/** A text stream that starts emitting only once `gate` resolves. */
export function gatedTextStream(model: Model<Api>, gate: Promise<void>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void gate.then(async () => {
		for await (const event of textStream(model, text)) stream.push(event);
	});
	return stream;
}

/** Responder whose first reply streams `firstReply` once it resolves, resolving `started` when that stream opens. */
export function gatedFirstReply(started: PromiseWithResolvers<void>, firstReply: Promise<string>): Responder {
	let calls = 0;
	return model => {
		if (calls++ > 0) return { content: [`ok:${sel(model)}`] };
		started.resolve();
		const stream = new AssistantMessageEventStream();
		void firstReply.then(async text => {
			for await (const event of textStream(model, text)) stream.push(event);
		});
		return stream;
	};
}

/** A finalized Anthropic 429 whose body is `message`. */
export function finalizeAnthropic429(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(Object.assign(new Error(message), { status: 429 }), {
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
}

/** Finalize an Anthropic-wire 503 whose gateway vetoed retries with `x-should-retry: false`. */
export function finalizeVetoed503(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(
			new AIError.AnthropicApiError(
				503,
				`503 {"type":"error","error":{"type":"api_error","message":"${message}"}}`,
				new Headers({ "x-should-retry": "false" }),
			),
			{ api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5" },
		);
}
/** A `cyber` classifier refusal declining with `explanation`. */
export function cyberRefusal(explanation = "Declined.", fields: Partial<MockResponse> = {}): MockResponse {
	return {
		stopReason: "error",
		stopDetails: { type: "refusal", category: "cyber", explanation },
		errorMessage: `Refusal (cyber): ${explanation}`,
		...fields,
	};
}

/** Runs a turn answered with Sonnet-signed thinking (attributed to Sonnet), then a second turn. */
export async function turnAfterSignedSeed({ session, agent }: FallbackRun): Promise<void> {
	await turn(session, "Seed signed thinking");
	const seeded = agent.state.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!seeded) throw new Error("Expected seeded assistant message");
	const signer = bundled(SONNET);
	seeded.api = signer.api;
	seeded.provider = signer.provider;
	seeded.model = signer.id;
	await turn(session);
}

/** Give the latest assistant turn `model`'s identity, as its real provider would have stamped it (the mock stamps its own). */
export function restampLastAssistant(agent: Agent, model: Model<Api>): void {
	const message = agent.state.messages.findLast((entry): entry is AssistantMessage => entry.role === "assistant");
	if (!message) throw new Error("Expected an assistant message");
	message.api = model.api;
	message.provider = model.provider;
	message.model = model.id;
}

// --- Routing and chains ------------------------------------------------------------------------

/** `provider/id`, plus `@route` for an OpenRouter-routed model. */
export function routedSelector(model: Model<Api>): string {
	const only =
		model.compat && "openRouterRouting" in model.compat ? model.compat.openRouterRouting?.only?.[0] : undefined;
	return only ? `${sel(model)}@${only}` : sel(model);
}

/** A session on a routed OpenRouter primary that rate-limits once, falling back to MINI; records routed selectors. */
export function routedFallback(h: RetryFallbackHarness, model: Model<Api>, role: string, settings = {}) {
	const routed: string[] = [];
	const { session } = h.fallback({
		model,
		chains: [MINI],
		roles: { default: role },
		settings,
		respond: (target, { attempt }) => {
			routed.push(routedSelector(target));
			return target.provider === "openrouter" && attempt === 0 ? RATE_LIMITED : { content: ["ok"] };
		},
	});
	return { session, routed };
}

export const LITELLM_CHAINS = { "litellm/Qwen3.8-27B": ["litellm/Qwen3.8-27B-hetzner"] };
export const chainWarning = (selector: string) =>
	`Fallback chain for role 'default' references unknown model: ${selector}`;

/** Session on `registry` whose only relevant config is its fallback chains; its agent never runs. */
export function chainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chains: readonly string[] | Readonly<Record<string, readonly string[]>>,
	deferRetryFallbackValidation = false,
): AgentSession {
	return h.fallback({ model: MINI, chains, session: { modelRegistry: registry, deferRetryFallbackValidation } })
		.session;
}

/** The CLI order: deferred-validation session, background refresh started, then validation. */
export function cliChainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chain: readonly string[],
	strategy: ModelRefreshStrategy = "offline",
): AgentSession {
	const session = chainSession(h, registry, chain, true);
	registry.refreshInBackground(strategy);
	session.validateRetryFallbackChains();
	return session;
}

// --- Events and attribution --------------------------------------------------------------------

export function untilEvent(session: AgentSession, match: (event: AgentSessionEvent) => boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (match(event)) resolve();
	});
	return promise;
}

export const isAdvisorUnavailable = (event: AgentSessionEvent) =>
	event.type === "notice" && event.source === "advisor" && event.message.includes("unavailable");
export const isFallbackSucceeded = (event: AgentSessionEvent) => event.type === "retry_fallback_succeeded";

/** Resolves on the session's next `type` event; rejects after 5s. */
export function nextSessionEvent(session: AgentSession, type: AgentSessionEvent["type"]): Promise<void> {
	return withTimeout(
		untilEvent(session, event => event.type === type),
		5_000,
		`${type} was not emitted after discovery settled`,
	);
}

/** The `servingModel` a session reports for a bundled selector with no thinking suffix. */
export function servedBy(selector: string, isFallback: boolean): ServingModel {
	return {
		selector,
		modelIdentity: selector,
		thinkingLevel: undefined,
		isFallback,
		contextWindow: bundled(selector).contextWindow,
	};
}

// --- Messages -----------------------------------------------------------------------------------

/** Text of a developer message, asserting the role. */
export function developerText(message: Message | undefined): string {
	if (message?.role !== "developer") throw new Error(`Expected developer message, got ${message?.role}`);
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}
