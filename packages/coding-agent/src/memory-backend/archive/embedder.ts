/**
 * The `archive` backend's embedder: `text-embedding-3-small` through whatever providers the model registry holds for
 * the `embeddings` role and its fallback chain, so an auth gateway serves it like any other model and no provider key
 * is read here. Every route is the same model, because the stored vectors only compare within one vector space.
 */

import { embedOpenAI, EmbeddingApiError } from "@oh-my-pi/pi-ai/embeddings";
import type { Settings } from "../../config/settings";
import { ARCHIVE_EMBEDDING_DIMENSION, ARCHIVE_EMBEDDING_MODEL } from "./openrouter";
import { type ArchiveModelHost, archiveModel, archiveRoutes } from "./routes";
/** How long a route that refused or failed is skipped: a spent budget, then an outage. */
export const ARCHIVE_EMBED_COOLDOWN_MS = 300_000;
export const ARCHIVE_EMBED_OUTAGE_COOLDOWN_MS = 30_000;

const DEFAULT_ROUTE = `openrouter/${ARCHIVE_EMBEDDING_MODEL}`;
const SAME_MODEL = /(^|\/)text-embedding-3-small$/;
const EMBED_TIMEOUT_MS = 8000;
const MAX_INPUT_CHARS = 8000;

/** A vector for `text`, or undefined for blank text; throws when no route can produce one. */
export type ArchiveEmbed = (text: string, signal?: AbortSignal) => Promise<readonly number[] | undefined>;

/** No route could embed: the text is still unembedded and worth retrying later. */
export class ArchiveEmbeddingUnavailableError extends Error {
	override readonly name = "ArchiveEmbeddingUnavailableError";
}

export interface ArchiveEmbedderOptions {
	fetch?: typeof fetch;
	now?: () => number;
}

/** A route refused the text itself. `permanent` once no route is left that might still take it. */
export class ArchiveEmbeddingRejectedError extends Error {
	override readonly name = "ArchiveEmbeddingRejectedError";
	readonly permanent: boolean;

	constructor(message: string, permanent: boolean) {
		super(message);
		this.permanent = permanent;
	}
}

/** A 400 or 422 that names the input; any other bad request may be the route's fault, so it is retried later. */
const INPUT_REFUSAL = /input\[|maximum (input|context) length|too (long|large|many tokens)|content.?(policy|filter)|moderation/i;

/** Route selector to the instant it may be tried again. Process-wide, so every session skips a failed route. */
const blocked = new Map<string, number>();

/** The configured routes that name the indexed model, in fallback order. */
export function archiveEmbeddingRoutes(settings: Settings): string[] {
	return archiveRoutes(settings, "embeddings", SAME_MODEL, DEFAULT_ROUTE);
}

/** How long to skip a route after `error`, or undefined when another route would fail the same way. */
function cooldownOf(error: unknown): number | undefined {
	if (error instanceof EmbeddingApiError) {
		const { status, message } = error;
		if (status === 402 || status === 429) return ARCHIVE_EMBED_COOLDOWN_MS;
		if (status === 403 && /limit|quota|credit|exceeded|billing|insufficient/i.test(message))
			return ARCHIVE_EMBED_COOLDOWN_MS;
		// The provider refused its own stored credential, or the gateway does not serve the model yet.
		if ((status === 401 || status === 403) && /no credential|authentication_error|permission_error/i.test(message))
			return ARCHIVE_EMBED_COOLDOWN_MS;
		if (status === 404 && /unknown model|model not found/i.test(message)) return ARCHIVE_EMBED_COOLDOWN_MS;
		return status >= 500 ? ARCHIVE_EMBED_OUTAGE_COOLDOWN_MS : undefined;
	}
	if (error instanceof TypeError) return ARCHIVE_EMBED_OUTAGE_COOLDOWN_MS;
	return error instanceof Error && error.name === "TimeoutError" ? ARCHIVE_EMBED_OUTAGE_COOLDOWN_MS : undefined;
}

export function openArchiveEmbedder(host: ArchiveModelHost, options: ArchiveEmbedderOptions = {}): ArchiveEmbed {
	const now = options.now ?? Date.now;
	return async (text, signal) => {
		const input = text.trim().slice(0, MAX_INPUT_CHARS);
		if (input === "") return undefined;
		const failures: string[] = [];
		let refused = false;
		let untried = false;
		for (const route of archiveEmbeddingRoutes(host.settings)) {
			if ((blocked.get(route) ?? 0) > now()) {
				failures.push(`${route}: cooling down`);
				untried = true;
				continue;
			}
			const found = await archiveModel(host, route);
			if (typeof found === "string") {
				failures.push(`${route}: ${found}`);
				continue;
			}
			const timeout = AbortSignal.timeout(EMBED_TIMEOUT_MS);
			try {
				const result = await embedOpenAI(
					found.model,
					{ input: [input], encodingFormat: "float" },
					{
						apiKey: found.apiKey,
						signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
						...(options.fetch === undefined ? {} : { fetch: options.fetch }),
					},
				);
				if (!SAME_MODEL.test(result.model)) {
					throw new Error(`${route} answered with ${result.model}, not ${ARCHIVE_EMBEDDING_MODEL}`);
				}
				const vector = result.embeddings[0]?.embedding;
				if (!Array.isArray(vector) || vector.length !== ARCHIVE_EMBEDDING_DIMENSION) {
					throw new Error(`${route} did not answer a ${ARCHIVE_EMBEDDING_DIMENSION}-value vector`);
				}
				blocked.delete(route);
				return vector;
			} catch (error) {
				if (
					error instanceof EmbeddingApiError &&
					(error.status === 413 ||
						((error.status === 400 || error.status === 422) && INPUT_REFUSAL.test(error.message)))
				) {
					refused = true;
					failures.push(`${route}: HTTP ${error.status}`);
					continue;
				}
				const cooldown = signal?.aborted ? undefined : cooldownOf(error);
				if (cooldown === undefined) throw error;
				blocked.set(route, now() + cooldown);
				untried = true;
				failures.push(`${route}: ${error instanceof EmbeddingApiError ? `HTTP ${error.status}` : "unreachable"}`);
			}
		}
		if (refused) {
			throw new ArchiveEmbeddingRejectedError(`embedding input refused (${failures.join("; ")})`, !untried);
		}
		throw new ArchiveEmbeddingUnavailableError(`no embedding route available (${failures.join("; ")})`);
	};
}
