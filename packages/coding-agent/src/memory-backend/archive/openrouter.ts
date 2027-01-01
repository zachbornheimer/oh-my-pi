/**
 * The judge and combiner models of the `archive` memory backend (embeddings live in `./embedder`):
 *  - `openArchiveJevJudge`: calibrated [0, 1] relevance probabilities from the `systemone` role's Jev routes.
 *  - `openArchiveHaikuCombiner`: merges a chronological cluster of similar facts into one canonical fact through the
 *    `memory` role's Haiku routes.
 *
 * Both resolve route and credential through the model registry (`./routes`).
 */

import { createNativeJudge, isJudgmentApi, NativeJudge } from "@oh-my-pi/pi-ai/judgment/native";
import type { NoulQuestion } from "@oh-my-pi/pi-ai/judgment/types";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { type ArchiveModelHost, archiveModel, archiveRoutes, firstArchiveRoute } from "./routes";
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
const HAIKU_MAX_OUTPUT_TOKENS = 1400;

export interface ArchiveProviderOptions {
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

const deadline = (ms: number, signal: AbortSignal | undefined): AbortSignal => {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const combinerRoutes = (host: ArchiveModelHost): string[] =>
	archiveRoutes(host.settings, "memory", /haiku/i, DEFAULT_HAIKU_ROUTE);

/** A judgment-API catalog row speaks its own dialect; any other row (an auth gateway's) serves System One. */
function judgeFor(model: Model, apiKey: string, options: ArchiveProviderOptions): NativeJudge {
	const connection = { apiKey, timeoutMs: JEV_TIMEOUT_MS, ...(options.fetch && { fetch: options.fetch }) };
	if (isJudgmentApi(model.api)) return createNativeJudge(model, connection);
	return new NativeJudge({
		...connection,
		api: "typesafe",
		provider: model.provider,
		model: model.id,
		baseUrl: model.baseUrl.replace(/\/v1\/?$/, ""),
	});
}

/** Scores candidate memories against the prompt in one batched Jev call. */
export function openArchiveJevJudge(host: ArchiveModelHost, options: ArchiveProviderOptions = {}): ArchiveJudge {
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

		const limit = deadline(JEV_TIMEOUT_MS, signal);
		const routes = archiveRoutes(host.settings, "systemone", /jev/i, DEFAULT_JEV_ROUTE);
		const { answers } = await firstArchiveRoute(host, routes, limit, (model, apiKey) =>
			judgeFor(model, apiKey, options).judge(
				{ state: { request: query.slice(0, 4000) }, questions },
				{ signal: limit },
			),
		);
		const scores = new Map<string, number>();
		batch.forEach((candidate, index) => {
			const answer = answers[`m_${index}`];
			if (answer?.type === "noul" && Number.isFinite(answer.noul)) {
				scores.set(candidate.id, Math.max(0, Math.min(1, answer.noul)));
			}
		});
		return scores;
	};
}

/** Whether this host holds a route that can merge facts. */
export async function archiveCombinerAvailable(host: ArchiveModelHost): Promise<boolean> {
	for (const route of combinerRoutes(host)) {
		if (typeof (await archiveModel(host, route)) !== "string") return true;
	}
	return false;
}

/** Combines a chronological cluster of similar facts into one canonical fact using Haiku. */
export function openArchiveHaikuCombiner(
	host: ArchiveModelHost,
	options: ArchiveProviderOptions = {},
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

		const limit = deadline(HAIKU_TIMEOUT_MS, signal);
		return firstArchiveRoute(host, combinerRoutes(host), limit, async (model, apiKey) => {
			const response = await completeSimple(
				model,
				{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
				{
					apiKey,
					temperature: 0,
					maxTokens: HAIKU_MAX_OUTPUT_TOKENS,
					signal: limit,
					...(options.fetch && { fetch: options.fetch }),
				},
			);
			// A truncated merge would replace the facts it was cut from.
			if (response.stopReason !== "stop") {
				throw new Error(response.errorMessage ?? `combiner stopped on ${response.stopReason}`);
			}
			let text = "";
			for (const block of response.content) if (block.type === "text") text += block.text;
			return text.trim() || undefined;
		});
	};
}
