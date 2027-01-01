/**
 * The `archive` backend's judge and merge models (embeddings live in `./embedder`), reached through the model registry
 * so an auth gateway serves them like any other model and no provider key is read here. OpenRouter is the route used
 * when a role names none.
 *  - `openArchiveJevJudge`: calibrated [0, 1] relevance probabilities from the `systemone` role and its fallback chain.
 *  - `openArchiveHaikuCombiner`: merges a chronological cluster of similar facts into one canonical fact with the
 *    Haiku entries of the `memory` role and its fallback chain.
 */

import { createNativeJudge, isJudgmentApi, NativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import type { NoulQuestion } from "@oh-my-pi/pi-ai/judgment/types";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { MAX_THINKING_SUFFIX_OPTIONS, parseModelString, splitSpeedSuffix } from "../../config/model-selector";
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
/** Per route: short enough that a hung first route leaves time for a fallback inside the 6 s recall budget. */
const JEV_TIMEOUT_MS = 2500;
const HAIKU_TIMEOUT_MS = 25_000;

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

/** The configured routes of `role` in fallback order, narrowed to `family`; `fallback` when none names it. */
function routesOf(host: ArchiveEmbedHost, role: string, family: RegExp, fallback: string): string[] {
	const primary = host.settings.getModelRoles()[role];
	// A role value may list several selectors, each with a speed or thinking suffix the registry does not know.
	const configured = [...(primary?.split(",") ?? []), ...(getRetryFallbackChains(host.settings)[role] ?? [])];
	const matching = configured
		.map(selector => splitSpeedSuffix(selector.trim()).base)
		.filter(selector => family.test(selector));
	return matching.length === 0 ? [fallback] : [...new Set(matching)];
}

const haikuRoutes = (host: ArchiveEmbedHost) => routesOf(host, "memory", /haiku/i, DEFAULT_HAIKU_ROUTE);

/** The model and credential behind `route`, or why it cannot be asked. */
async function connect(host: ArchiveEmbedHost, route: string): Promise<{ model: Model<Api>; apiKey: string } | string> {
	const parsed = parseModelString(route, MAX_THINKING_SUFFIX_OPTIONS);
	const model = parsed && host.modelRegistry.find(parsed.provider, parsed.id);
	if (!model) return "not in the model catalog";
	const apiKey = await host.modelRegistry.getApiKeyForProvider(model.provider);
	return apiKey ? { model, apiKey } : "no credential";
}

/** Asks each route in order, each under its own deadline, until one answers; a caller's abort ends the walk. */
async function firstAnswer<T>(
	host: ArchiveEmbedHost,
	routes: readonly string[],
	timeoutMs: number,
	signal: AbortSignal | undefined,
	ask: (model: Model<Api>, apiKey: string, bounded: AbortSignal) => Promise<T>,
): Promise<T> {
	const failures: string[] = [];
	for (const route of routes) {
		try {
			const connection = await connect(host, route);
			if (typeof connection === "string") {
				failures.push(`${route}: ${connection}`);
				continue;
			}
			const timeout = AbortSignal.timeout(timeoutMs);
			return await ask(connection.model, connection.apiKey, signal ? AbortSignal.any([signal, timeout]) : timeout);
		} catch (error) {
			if (signal?.aborted) throw error;
			failures.push(`${route}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	throw new Error(`no route answered (${failures.join("; ")})`);
}

/** Whether any configured Haiku route has a model and a credential. */
export async function hasArchiveHaikuRoute(host: ArchiveEmbedHost): Promise<boolean> {
	for (const route of haikuRoutes(host)) {
		if (typeof (await connect(host, route)) !== "string") return true;
	}
	return false;
}

/** A gateway lists Jev as a chat model and serves it on System One, next to its chat route. */
function judgeOf(model: Model<Api>, apiKey: string, options: ArchiveModelOptions): NativeJudge {
	const connection = { apiKey, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) };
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
		const questions: Record<string, NoulQuestion> = {};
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

		const routes = routesOf(host, "systemone", /jev/i, DEFAULT_JEV_ROUTE);
		const { answers } = await firstAnswer(host, routes, JEV_TIMEOUT_MS, signal, (model, apiKey, bounded) =>
			judgeOf(model, apiKey, options).judge(
				{ state: { request: query.slice(0, 4000) }, questions },
				{ signal: bounded },
			),
		);
		const scores = new Map<string, number>();
		batch.forEach((candidate, index) => {
			const raw = answers[`m_${index}`]?.noul;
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

		return firstAnswer(host, haikuRoutes(host), HAIKU_TIMEOUT_MS, signal, async (model, apiKey, bounded) => {
			const message = await completeSimple(
				model,
				{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
				{
					apiKey,
					temperature: 0,
					maxTokens: 1400,
					disableReasoning: true,
					signal: bounded,
					...(options.fetch === undefined ? {} : { fetch: options.fetch }),
				},
			);
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				throw new Error(message.errorMessage ?? `Haiku ${message.stopReason}`);
			}
			const text = message.content
				.flatMap(block => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim();
			return text === "" ? undefined : text;
		});
	};
}
