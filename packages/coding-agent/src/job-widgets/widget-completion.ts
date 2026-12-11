/**
 * One `widget`-role request, walked across the role's credentialed models.
 * The spec author and job captions share this; neither owns credentials,
 * cost, or which model runs.
 */
import { type AgentTelemetryConfig, instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Tool, ToolChoice, UserMessage } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { cfgPinWidgetModel } from "../config/pinned-run-model";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { providerRoleCandidatePool, roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { CostGateApi } from "../session/cost-gate";
import { cfgRetryFallbackChains } from "../session/settings";

export interface ModelJobWidgetAuthorOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	/** The root session id, for session-sticky credentials and telemetry. */
	sessionId: () => string | undefined;
	telemetry?: () => AgentTelemetryConfig | undefined;
	/** The session's secret obfuscation, when secret handling is on. */
	obfuscate?: () => ((text: string) => string) | undefined;
	/** Each completed request's assistant message and the user-turn text it answered, for usage accounting (purpose `job-widget`). */
	onUsage?: (message: AssistantMessage, prompt: string) => void;
	/** The session tree's current cost gate: refuses the request at the cap and adds its cost. */
	costGate?: () => CostGateApi | undefined;
	/** Provider of the session's active model; offline mode (`models.offline`) sends requests only there. */
	getSessionProvider?: () => string | undefined;
}

/** One `widget`-role request, sent unchanged to each candidate {@link completeWidgetRequest} tries. */
export interface WidgetRequest {
	systemPrompt: string;
	/** The user turn: the job's own text, which never repeats across requests. */
	prompt: string;
	tools?: Tool[];
	maxTokens: number;
	toolChoice?: ToolChoice;
	/** Telemetry kind of the request (`job_widget`, `job_caption`). */
	oneshotKind: string;
}

/**
 * Sends a `widget`-role request. Tries each model of the role's chain with a
 * usable credential in order, and stops at the first reply that is not an
 * error. With `models.pinWidget` (the default) and no configured
 * `retry.fallbackChains.widget`, only the first model runs: walking the
 * built-in chain logs zero-usage errors and drops the provider's prompt cache.
 * Every attempt passes the cost gate and reaches `onUsage`. Offline mode
 * (`models.offline`) keeps the chain on `getSessionProvider`'s provider, and
 * tries none without one.
 *
 * Resolves `undefined` when no candidate has a credential. Throws
 * `CostCapError` at the cost cap, an error on an aborted reply, and the last
 * attempt's error once every candidate has replied with one.
 */
export async function completeWidgetRequest(
	options: ModelJobWidgetAuthorOptions,
	request: WidgetRequest,
	signal: AbortSignal,
): Promise<AssistantMessage | undefined> {
	const { settings, modelRegistry } = options;
	const sessionId = options.sessionId();
	const costGate = options.costGate?.();
	let lastError: AssistantMessage | undefined;
	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text: request.prompt }],
		timestamp: Date.now(),
	};
	// The system prompt and tools are the reusable prefix (cached by the provider). The job's text
	// never repeats, so a cache breakpoint on it would only bill a cache write.
	markPerCallContextMessage(message);
	const context = { systemPrompt: [request.systemPrompt], messages: [message], tools: request.tools };
	const pool = widgetCandidatePool(options);
	const chain = resolveRoleChain("widget", settings, pool);
	const configuredChain = Array.isArray(cfgRetryFallbackChains.get(settings).widget);
	const attempts = cfgPinWidgetModel.get(settings) && !configuredChain ? chain.slice(0, 1) : chain;
	for (const { model } of attempts) {
		if (!(await modelRegistry.getApiKey(model, sessionId, { signal }))) continue;
		costGate?.admit();
		const response = await instrumentedCompleteSimple(
			model,
			context,
			{
				apiKey: modelRegistry.resolver(model, sessionId),
				signal,
				// Widget specs and captions are formatting work; a forced tool call also rules out thinking on some providers.
				disableReasoning: true,
				maxTokens: request.maxTokens,
				toolChoice: request.toolChoice,
			},
			{ telemetry: resolveTelemetry(options.telemetry?.(), sessionId), oneshotKind: request.oneshotKind },
		);
		costGate?.record(response.usage.cost.total);
		options.onUsage?.(response, request.prompt);
		if (response.stopReason === "aborted" || signal.aborted) {
			throw new Error(response.errorMessage ?? `${request.oneshotKind} request aborted`);
		}
		if (response.stopReason !== "error") return response;
		lastError = response;
	}
	if (lastError) throw new Error(lastError.errorMessage ?? `${request.oneshotKind} request failed`);
	return undefined;
}

function widgetCandidatePool(options: ModelJobWidgetAuthorOptions): Model[] {
	const { settings, modelRegistry } = options;
	if (!cfgOffline.get(settings)) return roleCandidatePool("widget", settings, modelRegistry);
	const provider = options.getSessionProvider?.();
	return provider ? providerRoleCandidatePool("widget", settings, modelRegistry, provider) : [];
}
