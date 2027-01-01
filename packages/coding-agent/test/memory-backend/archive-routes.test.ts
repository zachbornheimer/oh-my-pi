import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { EmbeddingApiError } from "@oh-my-pi/pi-ai/embeddings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../../src/config/settings";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import { archiveConsolidateFacts } from "../../src/memory-backend/archive/consolidate";
import { openArchiveHaikuCombiner, openArchiveJevJudge } from "../../src/memory-backend/archive/openrouter";
import {
	ARCHIVE_EMBED_MAX_ATTEMPTS,
	archiveRepairChunks,
	archiveWriteChunks,
} from "../../src/memory-backend/archive/retain";

const LIMIT = 8192;

/** A session whose only credential is the gateway's, as on a machine with no direct provider key. */
function gatewayHost() {
	return {
		settings: Settings.isolated({
			modelRoles: { systemone: "gw/typesafe/jev-latest", memory: "gw/anthropic/claude-haiku-5-5:auto" },
		}),
		modelRegistry: {
			find: (provider: string, id: string) =>
				provider === "gw" && !id.includes(":")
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
			getApiKeyForProvider: async (provider: string) => (provider === "gw" ? "stub" : undefined),
		},
	};
}

const hit = (id: string) => ({ id, body: id, at: "2026-01-01T00:00:00Z", score: 1 });

describe("archive model calls without a direct provider key", () => {
	it("judges through the gateway's System One route", async () => {
		const asked: string[] = [];
		const judge = openArchiveJevJudge(gatewayHost(), {
			fetch: (async (url: string | URL | Request) => {
				asked.push(String(url));
				return Response.json({
					model: "jev-latest",
					answers: { m_0: { type: "noul", noul: 0.91 }, m_1: { type: "noul", noul: 0.14 } },
				});
			}) as unknown as typeof fetch,
		});
		const scores = await judge("test query", [hit("a"), hit("b")]);
		expect([...scores]).toEqual([
			["a", 0.91],
			["b", 0.14],
		]);
		expect(asked).toEqual(["http://gateway.test/v1/systemone"]);
	});

	it("merges through the gateway's Haiku chat route", async () => {
		const asked: string[] = [];
		const chunk = (delta: object, finish_reason: string | null) =>
			`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		const combine = openArchiveHaikuCombiner(gatewayHost(), {
			fetch: (async (url: string | URL | Request) => {
				asked.push(String(url));
				return new Response(
					`${chunk({ role: "assistant", content: "merged id-1 id-2" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			}) as unknown as typeof fetch,
		});
		const merged = await combine([
			{ id: "id-1", at: "2026-01-01T00:00:00Z", body: "fact 1" },
			{ id: "id-2", at: "2026-01-02T00:00:00Z", body: "fact 2" },
		]);
		expect(merged).toBe("merged id-1 id-2");
		expect(asked).toEqual(["http://gateway.test/v1/chat/completions"]);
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

/** An embedder that rejects `poison` for its content and `flaky` for a passing reason. */
function embedder() {
	const asked: string[] = [];
	const embed = async (text: string): Promise<number[]> => {
		asked.push(text);
		if (text === "poison") throw new EmbeddingApiError("maximum context length exceeded", 400);
		if (text === "flaky") throw new EmbeddingApiError("unauthorized", 401);
		return [1, 2];
	};
	return { asked, embed };
}

describe("repair queue", () => {
	it("retries a pending chunk and never a permanently rejected one", async () => {
		const { db, client } = await store();
		const target = { sessionPath: "/s/a.jsonl", repository: "r", scope: "personal" };
		const chunks = ["poison", "flaky", "fine"].map((body, index) => ({ index, at: "2026-01-01T00:00:00Z", body }));
		await archiveWriteChunks(client, target, chunks, {});

		const first = embedder();
		expect(await archiveRepairChunks(client, target.sessionPath, first.embed)).toBe(1);
		expect(first.asked).toEqual(["fine", "flaky", "poison", "ok"]);
		for (let pass = 1; pass < ARCHIVE_EMBED_MAX_ATTEMPTS; pass++) {
			await archiveRepairChunks(client, target.sessionPath, first.embed);
		}
		const last = embedder();
		expect(await archiveRepairChunks(client, target.sessionPath, last.embed)).toBe(0);
		expect(last.asked).toEqual(["flaky"]);
		await db.close();
	});

	it("keeps chunks pending while the route refuses every text", async () => {
		const { db, client } = await store();
		const target = { sessionPath: "/s/a.jsonl", repository: "r", scope: "personal" };
		await archiveWriteChunks(client, target, [{ index: 0, at: "2026-01-01T00:00:00Z", body: "fine" }], {});
		const misconfigured = async (): Promise<number[]> => {
			throw new EmbeddingApiError("invalid model", 400);
		};
		for (let pass = 0; pass <= ARCHIVE_EMBED_MAX_ATTEMPTS; pass++) {
			await archiveRepairChunks(client, target.sessionPath, misconfigured);
		}
		expect(await archiveRepairChunks(client, target.sessionPath, embedder().embed)).toBe(1);
		await db.close();
	});

	it("stops consolidation from re-embedding a permanently rejected fact", async () => {
		const { db, client } = await store();
		await db.exec(
			"insert into public.memory_chunks (id, kind, occurred_at, body) values ('f1', 'fact', '2026-01-01', 'poison')",
		);
		const { asked, embed } = embedder();
		const run = () => archiveConsolidateFacts({ client, embed, combine: async () => undefined });
		for (let pass = 0; pass <= ARCHIVE_EMBED_MAX_ATTEMPTS; pass++) await run();
		expect(asked.filter(text => text === "poison")).toHaveLength(ARCHIVE_EMBED_MAX_ATTEMPTS);
		await db.close();
	});
});
