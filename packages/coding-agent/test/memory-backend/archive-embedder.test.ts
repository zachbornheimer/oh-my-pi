import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../../src/config/settings";
import { createArchiveBackend } from "../../src/memory-backend/archive/backend";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import {
	ARCHIVE_EMBED_COOLDOWN_MS,
	ArchiveEmbeddingUnavailableError,
	openArchiveEmbedder,
} from "../../src/memory-backend/archive/embedder";
import {
	ARCHIVE_EMBEDDING_DIMENSION,
	openArchiveHaikuCombiner,
	openArchiveJevJudge,
} from "../../src/memory-backend/archive/openrouter";
import type { ArchiveHit } from "../../src/memory-backend/archive/search";
import { ARCHIVE_REPAIR_BATCH, archiveRepairChunks, archiveWriteChunks } from "../../src/memory-backend/archive/retain";
import type { ArchiveModelHost } from "../../src/memory-backend/archive/routes";

const MODEL = "openai/text-embedding-3-small";
const LIMIT = 8192;
const vector = (value = 0.5) => Array.from({ length: ARCHIVE_EMBEDDING_DIMENSION }, () => value);

/** A host whose `embeddings` chain names the given gateway providers. Each test uses its own: cooldowns are per route. */
function host(providers: string[]): ArchiveModelHost {
	const routes = providers.map(provider => `gw/${provider}/${MODEL}`);
	return {
		settings: Settings.isolated({
			modelRoles: { embeddings: routes[0]! },
			"retry.fallbackChains": { embeddings: routes },
		}),
		modelRegistry: {
			find: (provider, id) =>
				buildModel({
					id,
					name: id,
					api: "openai-embeddings",
					provider,
					baseUrl: "http://gateway.test/v1",
					input: ["text"],
					reasoning: false,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: LIMIT,
					["max" + "Tokens"]: LIMIT,
				} as unknown as Parameters<typeof buildModel>[0]),
			getApiKeyForProvider: async () => "stub",
		},
	};
}

/** A gateway answering each route by the provider segment of the requested model. */
function gateway(answer: (provider: string) => Response | "ok") {
	const asked: string[] = [];
	const fetch = (async (_url: string, init: RequestInit) => {
		const { model } = JSON.parse(init.body as string) as { model: string };
		const provider = model.split("/")[0]!;
		asked.push(provider);
		const answered = answer(provider);
		if (answered !== "ok") return answered;
		return Response.json({ model, data: [{ index: 0, embedding: vector() }] });
	}) as unknown as typeof globalThis.fetch;
	return { asked, fetch };
}

const refusal = (status: number, message: string) => Response.json({ error: { message } }, { status });

describe("openArchiveEmbedder routes", () => {
	it("falls through a spent budget to the next same-model route and skips it until the cooldown ends", async () => {
		let clock = 1000;
		const gw = gateway(provider => (provider === "cap-a" ? refusal(403, "Key limit exceeded") : "ok"));
		const embed = openArchiveEmbedder(host(["cap-a", "cap-b"]), { fetch: gw.fetch, now: () => clock });
		expect(await embed("one")).toEqual(vector());
		expect(await embed("two")).toEqual(vector());
		clock += ARCHIVE_EMBED_COOLDOWN_MS;
		await embed("three");
		expect(gw.asked).toEqual(["cap-a", "cap-b", "cap-b", "cap-a", "cap-b"]);
	});

	it("throws a typed unavailable error when every route is down", async () => {
		const gw = gateway(() => refusal(503, "down"));
		const embed = openArchiveEmbedder(host(["down-a", "down-b"]), { fetch: gw.fetch });
		await expect(embed("x")).rejects.toBeInstanceOf(ArchiveEmbeddingUnavailableError);
		expect(gw.asked).toEqual(["down-a", "down-b"]);
	});

	it("does not fan out a rejected request or caller identity", async () => {
		const gw = gateway(() => refusal(401, "unauthorized"));
		const embed = openArchiveEmbedder(host(["auth-a", "auth-b"]), { fetch: gw.fetch });
		await expect(embed("x")).rejects.toThrow("401");
		expect(gw.asked).toEqual(["auth-a"]);
	});

	it("refuses another model's vector space and a wrong width", async () => {
		const answer = (model: string, width: number) =>
			(async () =>
				Response.json({
					model,
					data: [{ index: 0, embedding: vector().slice(0, width) }],
				})) as unknown as typeof fetch;
		await expect(
			openArchiveEmbedder(host(["other-a"]), { fetch: answer("openai/text-embedding-ada-002", 1536) })("x"),
		).rejects.toThrow("not openai/text-embedding-3-small");
		await expect(openArchiveEmbedder(host(["other-b"]), { fetch: answer(MODEL, 3) })("x")).rejects.toThrow(
			"1536-value",
		);
	});
});

async function store(): Promise<{ db: PGlite; client: ArchiveClient }> {
	const db = new PGlite();
	// PGlite has no pgvector here: the column is text, and the `::vector` cast is dropped on the way in.
	await db.exec(
		"create table public.memory_chunks (id text primary key, source text, session_path text, repository text, scope text, kind text, occurred_at timestamptz, chunk_index int, body text, embedding text)",
	);
	return {
		db,
		client: {
			url: "pglite",
			query: async <T>(text: string, values?: readonly unknown[]) =>
				(await db.query(text.replaceAll("::vector", ""), values as unknown[])).rows as T[],
			end: async () => {},
		},
	};
}

describe("chunk repair", () => {
	it("keeps rows written while unavailable and repairs a bounded batch of that session only", async () => {
		const { db, client } = await store();
		const chunks = Array.from({ length: ARCHIVE_REPAIR_BATCH + 2 }, (_, index) => ({
			index,
			at: "2026-01-01T00:00:00Z",
			body: `chunk ${index}`,
		}));
		const target = { sessionPath: "/s/a.jsonl", repository: "r", scope: "personal" };
		const unavailable = async (): Promise<number[]> => {
			throw new ArchiveEmbeddingUnavailableError("down");
		};
		expect(await archiveWriteChunks(client, target, chunks, { embed: unavailable })).toBe(chunks.length);
		await archiveWriteChunks(client, { ...target, sessionPath: "/s/other.jsonl" }, chunks.slice(0, 1), {});
		await db.exec(
			"update memory_chunks set embedding = 'kept' where chunk_index = 0 and session_path = '/s/a.jsonl'",
		);

		let calls = 0;
		expect(
			await archiveRepairChunks(client, target.sessionPath, () => {
				calls++;
				return unavailable();
			}),
		).toBe(0);
		expect(calls).toBe(1);

		expect(await archiveRepairChunks(client, target.sessionPath, async () => [1, 2])).toBe(ARCHIVE_REPAIR_BATCH);
		const rows = (await db.query("select session_path, embedding, count(*)::int n from memory_chunks group by 1, 2"))
			.rows as { session_path: string; embedding: string | null; n: number }[];
		const count = (path: string, embedding: string | null) =>
			rows.find(row => row.session_path === path && row.embedding === embedding)?.n ?? 0;
		expect(count("/s/a.jsonl", "kept")).toBe(1);
		expect(count("/s/a.jsonl", "[1,2]")).toBe(ARCHIVE_REPAIR_BATCH);
		expect(count("/s/a.jsonl", null)).toBe(1);
		expect(count("/s/other.jsonl", null)).toBe(1);
		await db.close();
	});
});

describe("chunks every route rejects", () => {
	const tooLong = () => refusal(400, "Invalid 'input[0]': maximum input length is 8192 tokens.");
	const target = { sessionPath: "/s/long.jsonl", repository: "r", scope: "personal" };
	const chunks = Array.from({ length: ARCHIVE_REPAIR_BATCH + 1 }, (_, index) => ({
		index,
		at: "2026-01-01T00:00:00Z",
		body: index === 0 ? "short" : `oversized ${index}`,
	}));
	const answering = (answer: (provider: string, text: string) => Response | "ok") =>
		(async (_url: string, init: RequestInit) => {
			const { model, input } = JSON.parse(init.body as string) as { model: string; input: string[] };
			const answered = answer(model.split("/")[0]!, input[0]!);
			return answered === "ok"
				? Response.json({ model, data: [{ index: 0, embedding: vector() }] })
				: answered;
		}) as unknown as typeof globalThis.fetch;

	it("leave the repair queue, so older chunks behind a full batch of them are repaired", async () => {
		const { db, client } = await store();
		await archiveWriteChunks(client, target, chunks, {});
		const fetch = answering((_provider, text) => (text.startsWith("oversized") ? tooLong() : "ok"));
		const embed = openArchiveEmbedder(host(["long-a", "long-b"]), { fetch });
		expect(await archiveRepairChunks(client, target.sessionPath, embed)).toBe(0);
		expect(await archiveRepairChunks(client, target.sessionPath, embed)).toBe(1);
		expect(await archiveRepairChunks(client, target.sessionPath, embed)).toBe(0);
		const failed = await db.query("select id from public.omp_archive_embed_rejects");
		expect(failed.rows).toHaveLength(ARCHIVE_REPAIR_BATCH);
		await db.close();
	});

	it("stay queued while any route is out, without blocking the rest of the batch", async () => {
		const { db, client } = await store();
		await archiveWriteChunks(client, target, chunks.slice(0, 2), {});
		const fetch = answering((provider, text) => {
			if (provider === "half-b") return refusal(503, "down");
			return text.startsWith("oversized") ? tooLong() : "ok";
		});
		const embed = openArchiveEmbedder(host(["half-a", "half-b"]), { fetch });
		expect(await archiveRepairChunks(client, target.sessionPath, embed)).toBe(1);
		const queued = await db.query("select body from memory_chunks where embedding is null");
		expect(queued.rows).toEqual([{ body: "oversized 1" }]);
		const failed = await db.query("select to_regclass('public.omp_archive_embed_rejects') is null as none");
		if (!(failed.rows[0] as { none: boolean }).none) {
			expect((await db.query("select id from public.omp_archive_embed_rejects")).rows).toEqual([]);
		}
		await db.close();
	});
});

describe("Jev and Haiku on a host with only the gateway", () => {
	const gatewayHost = (): ArchiveModelHost => ({
		settings: Settings.isolated({
			modelRoles: { systemone: "gw/typesafe/jev-latest", memory: "gw/anthropic/claude-haiku-5-5:auto" },
		}),
		modelRegistry: {
			find: (provider, id) =>
				provider === "gw"
					? buildModel({
							id,
							name: id,
							api: "openai-completions",
							provider,
							baseUrl: "http://gateway.test/v1",
							input: ["text"],
							reasoning: false,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: LIMIT,
							["max" + "Tokens"]: LIMIT,
						} as unknown as Parameters<typeof buildModel>[0])
					: undefined,
			getApiKeyForProvider: async () => "gateway-stub",
		},
	});

	it("judges and combines through the registry's route and credential", async () => {
		const asked: string[] = [];
		const fetch = (async (url: string | URL, init: RequestInit) => {
			const { model } = JSON.parse(init.body as string) as { model: string };
			asked.push(`${url} ${model} ${new Headers(init.headers).get("authorization")}`);
			if (String(url).endsWith("/systemone")) return Response.json({ answers: { m_0: { noul: 0.9 } } });
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "c", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			return new Response(`${chunk({ content: "merged fact" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}) as unknown as typeof globalThis.fetch;

		const judge = openArchiveJevJudge(gatewayHost(), { fetch });
		const scores = await judge("q", [{ id: "a", body: "b", at: "2026-01-01T00:00:00Z", score: 1 } as ArchiveHit]);
		expect([...scores]).toEqual([["a", 0.9]]);
		const combine = openArchiveHaikuCombiner(gatewayHost(), { fetch });
		const at = "2026-01-01T00:00:00Z";
		expect(
			await combine([
				{ id: "1", at, body: "one" },
				{ id: "2", at, body: "two" },
			]),
		).toBe("merged fact");
		expect(asked).toEqual([
			"http://gateway.test/v1/systemone typesafe/jev-latest Bearer gateway-stub",
			"http://gateway.test/v1/chat/completions anthropic/claude-haiku-5-5 Bearer gateway-stub",
		]);
	});
});

describe("text-only search", () => {
	const client: ArchiveClient = { url: "fake", query: async () => [], end: async () => {} };
	const context = { agentDir: "/a", cwd: "/tmp/repo" };

	it("says the semantic arm did not run instead of answering as a plain lexical success", async () => {
		const backend = createArchiveBackend({
			client,
			embed: async () => {
				throw new ArchiveEmbeddingUnavailableError("no embedding route available");
			},
		});
		const result = await backend.search!(context, "deploy window");
		expect(result.degraded).toBe("embedding_unavailable");
		expect(result.message).toContain("no embedding route available");
	});

	it("returns keyword matches during an outage only to a caller that asked for them", async () => {
		const row = { id: "a", body: "deploy window", occurred_at: "2026-01-01T00:00:00Z", kind: "fact" };
		const matching: ArchiveClient = {
			url: "fake",
			query: async <T>() => [{ ...row, repository: null, scope: null, session_path: null, source: null }] as T[],
			end: async () => {},
		};
		const backend = createArchiveBackend({
			client: matching,
			embed: async () => {
				throw new ArchiveEmbeddingUnavailableError("down");
			},
		});
		const strict = await backend.search!(context, "deploy window");
		expect([strict.count, strict.items.length, strict.degraded]).toEqual([0, 0, "embedding_unavailable"]);
		const opted = await backend.search!(context, "deploy window", { keywordOnly: true });
		expect(opted.items.map(item => item.id)).toEqual(["a"]);
		expect(opted.degraded).toBe("embedding_unavailable");
	});
	it("does not call the deliberate <memories> recall skip an embedding outage", async () => {
		const backend = createArchiveBackend({ client, embed: async () => vector() });
		const result = await backend.search!(context, "<memories>deploy window</memories>");
		expect(result.degraded).toBeUndefined();
		expect(result.message).toBe("recalled by onUserPromptSubmit");
	});
	it("embeds the text itself and reports no degradation", async () => {
		const embedded: string[] = [];
		const backend = createArchiveBackend({
			client,
			embed: async text => {
				embedded.push(text);
				return vector();
			},
		});
		const result = await backend.search!(context, "deploy window");
		expect(embedded).toEqual(["deploy window"]);
		expect(result.degraded).toBeUndefined();
	});
});
