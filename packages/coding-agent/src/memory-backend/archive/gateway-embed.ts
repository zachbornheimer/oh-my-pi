/**
 * Query embeddings for session recall through the fleet auth gateway, the way `memory_search` embeds.
 *
 * The caller's scoped gateway identity is the only credential: no provider key, key file or keychain is
 * read, so rotating a key at the gateway reaches every caller and a host without a gateway identity
 * reports "no embedding provider" instead of falling onto another route.
 */

import { ARCHIVE_EMBEDDING_DIMENSION, ARCHIVE_EMBEDDING_MODEL } from "./openrouter";

/** The fleet gateway's tailnet address; `AUTH_GATEWAY_URL` overrides it (relay sandboxes). */
export const GATEWAY_DEFAULT_URL = "http://mcp-gateway.tail158749.ts.net:4000";
export const GATEWAY_EMBEDDINGS_PATH = "/v1/embeddings";
const EMBED_TIMEOUT_MS = 8000;
const QUERY_CHARS = 8000;

export interface GatewayEmbedderOptions {
	env?: NodeJS.ProcessEnv;
	fetch?: typeof fetch;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const value = env[name]?.trim();
	return value ? value : undefined;
}

/** Embeds one query with the archive's indexed model; resolves `undefined` when the host holds no gateway identity. */
export function openGatewayEmbedder(
	options: GatewayEmbedderOptions = {},
): (text: string, signal?: AbortSignal) => Promise<readonly number[] | undefined> {
	const env = options.env ?? process.env;
	const send = options.fetch ?? globalThis.fetch;
	return async (text, signal) => {
		const query = text.trim();
		if (query === "") return undefined;
		const token =
			envValue(env, "AUTH_GATEWAY_TOKEN") ??
			envValue(env, "CAPABILITY_GATEWAY_TOKEN") ??
			envValue(env, "OMP_AUTH_GATEWAY_TOKEN");
		if (!token) return undefined;
		const base = (envValue(env, "AUTH_GATEWAY_URL") ?? GATEWAY_DEFAULT_URL).replace(/\/+$/, "");
		const timeout = AbortSignal.timeout(EMBED_TIMEOUT_MS);
		const response = await send(`${base}${GATEWAY_EMBEDDINGS_PATH}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: ARCHIVE_EMBEDDING_MODEL, input: [query.slice(0, QUERY_CHARS)] }),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) throw new Error(`gateway embeddings HTTP ${response.status}`);
		const body = (await response.json()) as { data?: { embedding?: unknown }[] };
		const vector = body.data?.[0]?.embedding;
		if (!Array.isArray(vector) || vector.length !== ARCHIVE_EMBEDDING_DIMENSION) {
			throw new Error("gateway embeddings returned an invalid vector");
		}
		return vector as number[];
	};
}
