/**
 * Model calls for the `archive` memory backend (embeddings live in `./embedder`):
 *  - `openArchiveJevJudge`: calibrated [0, 1] relevance probabilities from a System One Jev route.
 *  - `openArchiveHaikuCombiner`: merges a chronological cluster of similar facts into one canonical
 *    fact on a Haiku route.
 *
 * Both run on the session's model registry, like the embedder, so an auth gateway serves them and no
 * provider key is read here. Routes come from the `systemone` and `memory` roles and their fallback chains.
 */

import { createNativeJudge, isJudgmentApi, NativeJudge } from "@oh-my-pi/pi-ai/judgment";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../../config/model-selector";
import type { Settings } from "../../config/settings";
import { getRetryFallbackChains } from "../../session/retry-fallback-chains";
import type { ArchiveEmbedHost } from "./embedder";
import type { ArchiveHit, ArchiveJudge } from "./search";

/** The model and width of the stored vectors; a query vector only compares within the same space. */
export const ARCHIVE_EMBEDDING_MODEL = "openai/text-embedding-3-small";
export const ARCHIVE_EMBEDDING_DIMENSION = 1536;
export const ARCHIVE_JEV_MAX_QUESTIONS = 26;
export const ARCHIVE_JEV_SNIPPET_CHARS = 3600;

const DEFAULT_JEV_ROUTE = "openrouter/~typesafe/jev-latest";
const DEFAULT_HAIKU_ROUTE = "openrouter/anthropic/claude-haiku-4.5";
const JEV_TIMEOUT_MS = 6000;
const HAIKU_TIMEOUT_MS = 25_000;
const HAIKU_OUTPUT_LIMIT = 1400;

export interface ArchiveModelOptions {
	fetch?: typeof fetch;
}

export interface ArchiveClusterFactInput {
	id: string;
	repository?: string;
	at: string;
	body: string;
}

export type ArchiveFactCombiner = (
	facts: readonly ArchiveClusterFactInput[],
	signal?: AbortSignal,
) => Promise<string | undefined>;

/** A role's configured routes that serve the `family` of model, in fallback order. */
export function archiveModelRoutes(settings: Settings, role: string, family: RegExp, fallback: string): string[] {
	const primary = settings.getModelRoles()[role];
	const configured = [...(primary ? [primary] : []), ...(getRetryFallbackChains(settings)[role] ?? [])];
	// A role value may carry a thinking level (`…:auto`); the registry knows only the model.
	const same = configured
		.map(selector => splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS).base)
		.filter(selector => selector.includes("/") && family.test(selector));
	return same.length === 0 ? [fallback] : [...new Set(same)];
}

interface ArchiveRoute {
	model: Model<Api>;
	apiKey: string;
}

/** The routes that have a catalog model and a credential, in order. */
async function* usableRoutes(host: ArchiveEmbedHost, routes: readonly string[]): AsyncGenerator<ArchiveRoute> {
	for (const route of routes) {
		const slash = route.indexOf("/");
		const model = host.modelRegistry.find(route.slice(0, slash), route.slice(slash + 1));
		if (!model) continue;
		const apiKey = await host.modelRegistry.getApiKeyForProvider(model.provider);
		if (apiKey) yield { model, apiKey };
	}
}

/** The first answer among `routes`; a failed route falls through to the next until `signal` aborts. */
async function onRoutes<T>(
	host: ArchiveEmbedHost,
	routes: readonly string[],
	signal: AbortSignal,
	call: (route: ArchiveRoute) => Promise<T>,
): Promise<T> {
	let failure: unknown;
	for await (const route of usableRoutes(host, routes)) {
		try {
			return await call(route);
		} catch (error) {
			if (signal.aborted) throw error;
			failure = error;
		}
	}
	throw failure ?? new Error(`no usable route (${routes.join(", ")})`);
}

const haikuRoutes = (settings: Settings) => archiveModelRoutes(settings, "memory", /haiku/, DEFAULT_HAIKU_ROUTE);

/** Whether some Haiku route has a credential, so this host can merge facts. */
export async function archiveCanCombine(host: ArchiveEmbedHost): Promise<boolean> {
	return !(await usableRoutes(host, haikuRoutes(host.settings)).next()).done;
}

/** A gateway lists Jev as a chat model under `/v1`; its System One endpoint is `/v1/systemone` beside it. */
function jevClient({ model, apiKey }: ArchiveRoute, options: ArchiveModelOptions): NativeJudge {
	const connection = {
		apiKey,
		...(model.headers === undefined ? {} : { headers: model.headers }),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
	};
	if (isJudgmentApi(model.api)) return createNativeJudge(model, connection);
	return new NativeJudge({
		...connection,
		api: "typesafe",
		provider: model.provider,
		model: model.requestModelId ?? model.id,
		baseUrl: model.baseUrl.replace(/\/v1\/?$/, ""),
	});
}

/** Scores candidate memories against the prompt in one batched Jev call. */
export function openArchiveJevJudge(host: ArchiveEmbedHost, options: ArchiveModelOptions = {}): ArchiveJudge {
	return async (query, candidates: readonly ArchiveHit[], signal) => {
		if (candidates.length === 0) return new Map();

		const batch = candidates.slice(0, ARCHIVE_JEV_MAX_QUESTIONS);
		const questions: Record<
			string,
			{ type: "noul"; instructions: string; criteria: { true: string; false: string } }
		> = {};
		batch.forEach((candidate, index) => {
			const snippet = candidate.body.replace(/\s+/g, " ").trim().slice(0, ARCHIVE_JEV_SNIPPET_CHARS);
			const kind = candidate.kind ?? "memory";
			const repo = candidate.repository ?? "unknown";
			questions[`m_${index}`] = {
				type: "noul",
				instructions: `Would showing this recorded memory (${kind}, repo: ${repo}): "${snippet}" help the agent answer or avoid a mistake on this request?`,
				criteria: {
					true: "Contains the answer, a relevant past finding, or a rule/deprecation/gotcha about the tools, files, or repositories involved in the request.",
					false: "Unrelated to the request and only matches generic words.",
				},
			};
		});

		const routes = archiveModelRoutes(host.settings, "systemone", /jev/, DEFAULT_JEV_ROUTE);
		const timeout = AbortSignal.timeout(JEV_TIMEOUT_MS);
		const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const { answers } = await onRoutes(host, routes, bounded, route =>
			jevClient(route, options).judge({ state: { request: query.slice(0, 4000) }, questions }, { signal: bounded }),
		);
		const scores = new Map<string, number>();
		batch.forEach((candidate, index) => {
			const answer = answers[`m_${index}`];
			const raw = answer && "noul" in answer ? answer.noul : undefined;
			if (typeof raw === "number" && Number.isFinite(raw)) {
				scores.set(candidate.id, Math.max(0, Math.min(1, raw)));
			}
		});
		return scores;
	};
}

/** Combines a chronological cluster of similar facts into one canonical fact using Haiku. */
export function openArchiveHaikuCombiner(
	host: ArchiveEmbedHost,
	options: ArchiveModelOptions = {},
): ArchiveFactCombiner {
	return async (facts, signal) => {
		if (facts.length === 0) return undefined;
		if (facts.length === 1) return facts[0]?.body;

		const prompt = [
			"Combine the following chronologically ordered memory facts into ONE canonical fact.",
			"Rules:",
			"1. Preserve EVERY concrete identifier, file path, IP address, hostname, command, version, SHA, error message, and number from all entries.",
			"2. If a newer entry contradicts an older entry, keep the newer state.",
			"3. Keep a `[context: ...]` header on the first line, then concise prose or numbered points.",
			"4. Output ONLY the combined fact text, with no preamble or markdown code fences.",
			"",
			...facts.map(
				(fact, idx) => `--- Fact ${idx + 1} (${fact.at}, repo: ${fact.repository ?? "unknown"}) ---\n${fact.body}`,
			),
		].join("\n\n");

		const timeout = AbortSignal.timeout(HAIKU_TIMEOUT_MS);
		const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
		return onRoutes(host, haikuRoutes(host.settings), bounded, async ({ model, apiKey }) => {
			const message = await completeSimple(
				model,
				{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
				{
					apiKey,
					temperature: 0,
					maxTokens: HAIKU_OUTPUT_LIMIT,
					signal: bounded,
					...(options.fetch === undefined ? {} : { fetch: options.fetch }),
				},
			);
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				throw new Error(message.errorMessage ?? `Haiku ${message.stopReason}`);
			}
			const text = message.content
				.map(part => (part.type === "text" ? part.text : ""))
				.join("")
				.trim();
			return text === "" ? undefined : text;
		});
	};
}
