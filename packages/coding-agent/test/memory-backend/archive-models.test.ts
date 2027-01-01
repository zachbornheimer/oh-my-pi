import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "bun:test";
import { EmbeddingApiError } from "@oh-my-pi/pi-ai/embeddings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../../src/config/settings";
import { createArchiveBackend } from "../../src/memory-backend/archive/backend";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import { archiveConsolidateFacts, maybeScheduleDailyConsolidation } from "../../src/memory-backend/archive/consolidate";
import {
	hasArchiveHaikuRoute,
	openArchiveHaikuCombiner,
	openArchiveJevJudge,
} from "../../src/memory-backend/archive/openrouter";
import { ARCHIVE_REPAIR_BATCH, archiveRepairChunks } from "../../src/memory-backend/archive/retain";
import type { ArchiveHit } from "../../src/memory-backend/archive/search";
import type { AgentSession } from "../../src/session/agent-session";

const BASE = "http://gateway.test/v1";

/** A host with no provider key of its own: every model is served by the gateway provider `gw`. */
function host(
	served: readonly string[] = ["typesafe/jev-latest", "anthropic/claude-haiku-5-5"],
	systemoneFallbacks: string[] = [],
) {
	return {
		settings: Settings.isolated({
			modelRoles: { systemone: "gw/typesafe/jev-latest", memory: "gw/anthropic/claude-haiku-5-5" },
			"retry.fallbackChains": { systemone: systemoneFallbacks },
		}),
		modelRegistry: {
			find: (provider: string, id: string) =>
				provider === "gw" && served.includes(id)
					? buildModel({
							id,
							name: id,
							api: "openai-completions",
							provider,
							baseUrl: BASE,
							input: ["text"],
							reasoning: false,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 8192,
							maxTokens: 8192,
						})
					: undefined,
			getApiKeyForProvider: async () => "stub",
		},
	};
}

function recording(answer: () => Response) {
	const asked: { url: string; model: string }[] = [];
	const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const body: { model: string } = JSON.parse(String(init?.body));
		asked.push({ url: String(url), model: body.model });
		return answer();
	}) as typeof globalThis.fetch;
	return { asked, fetch };
}

describe("archive Jev and Haiku on a host with only the gateway", () => {
	it("finds the Haiku route in a listed role value that carries a speed suffix", async () => {
		const listed = {
			...host(),
			settings: Settings.isolated({
				modelRoles: { memory: "gw/anthropic/claude-haiku-5-5:fast, openrouter/anthropic/claude-haiku-4.5" },
			}),
		};
		expect(await hasArchiveHaikuRoute(listed)).toBe(true);
	});
	it("judges through the gateway's System One route", async () => {
		const gw = recording(() =>
			Response.json({ model: "typesafe/jev-latest", answers: { m_0: { type: "noul", noul: 0.9 } } }),
		);
		const hit = { id: "a", body: "a", kind: "fact" } as ArchiveHit;
		const scores = await openArchiveJevJudge(host(), { fetch: gw.fetch })("query", [hit]);
		expect(scores.get("a")).toBe(0.9);
		expect(gw.asked).toEqual([{ url: `${BASE}/systemone`, model: "typesafe/jev-latest" }]);
	});

	it("moves to the next Jev route when the first one refuses", async () => {
		const answered = [
			Response.json({ error: { message: "no such model" } }, { status: 400 }),
			Response.json({ model: "jev", answers: { m_0: { type: "noul", noul: 0.7 } } }),
		];
		const gw = recording(() => answered.shift()!);
		const chained = host(["typesafe/jev-latest", "backup/jev-latest"], ["gw/backup/jev-latest"]);
		const hit = { id: "a", body: "a", kind: "fact" } as ArchiveHit;
		const scores = await openArchiveJevJudge(chained, { fetch: gw.fetch })("query", [hit]);
		expect(scores.get("a")).toBe(0.7);
		expect(gw.asked.map(call => call.model)).toEqual(["typesafe/jev-latest", "backup/jev-latest"]);
	});
	it("reaches the fallback when the first Jev route hangs", async () => {
		let calls = 0;
		const fetch = ((_url: string | URL | Request, init?: RequestInit) => {
			if (++calls > 1) {
				return Promise.resolve(Response.json({ model: "jev", answers: { m_0: { type: "noul", noul: 0.6 } } }));
			}
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			});
		}) as typeof globalThis.fetch;
		const chained = host(["typesafe/jev-latest", "backup/jev-latest"], ["gw/backup/jev-latest"]);
		const hit = { id: "a", body: "a", kind: "fact" } as ArchiveHit;
		const recallBudget = AbortSignal.timeout(6000);
		const scores = await openArchiveJevJudge(chained, { fetch })("query", [hit], recallBudget);
		expect(scores.get("a")).toBe(0.6);
	}, 10_000);

	it("judges a backend search with the model built from the calling session", async () => {
		const row = { id: "a", body: "deploy window", occurred_at: "2026-01-01T00:00:00Z", kind: "fact" };
		const client: ArchiveClient = { url: "fake", query: async <T>() => [row] as T[], end: async () => {} };
		const hosts: unknown[] = [];
		const backend = createArchiveBackend({
			client,
			embed: async () => [1],
			openJudge: built => async (_query, candidates) => {
				hosts.push(built);
				return new Map(candidates.map(candidate => [candidate.id, 0.9]));
			},
		});
		const session = {} as AgentSession;
		const found = await backend.search!({ agentDir: "/a", cwd: "/tmp/repo", session }, "deploy window");
		expect(found.items.map(item => item.score)).toEqual([0.9]);
		expect(hosts).toEqual([session]);
	});
	it("merges facts with the memory role's Haiku model", async () => {
		const chunk = (choice: object) =>
			`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "m", choices: [choice] })}\n\n`;
		const gw = recording(
			() =>
				new Response(
					`${chunk({ index: 0, delta: { content: "merged fact" } })}${chunk({ index: 0, delta: {}, finish_reason: "stop" })}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const facts = [
			{ id: "1", at: "2026-01-01T00:00:00Z", body: "one" },
			{ id: "2", at: "2026-01-02T00:00:00Z", body: "two" },
		];
		expect(await openArchiveHaikuCombiner(host(), { fetch: gw.fetch })(facts)).toBe("merged fact");
		expect(gw.asked).toEqual([{ url: `${BASE}/chat/completions`, model: "anthropic/claude-haiku-5-5" }]);
	});

	it("claims the daily consolidation only when a Haiku route can serve it", async () => {
		const client: ArchiveClient = { url: "fake", query: async <T>() => [{}] as T[], end: async () => {} };
		const schedule = (served: string[]) =>
			maybeScheduleDailyConsolidation(client, async () => undefined, { host: host(served), run: async () => {} });
		expect(await schedule([])).toBe(false);
		expect(await schedule(["anthropic/claude-haiku-5-5"])).toBe(true);
	});
});

describe("repair of a text the route rejects", () => {
	async function store() {
		const db = new PGlite();
		// PGlite has no pgvector here: the column is text, and the `::vector` cast is dropped on the way in.
		await db.exec(
			"create table public.memory_chunks (id text primary key, session_path text, kind text, occurred_at timestamptz, chunk_index int, body text, embedding text)",
		);
		const client: ArchiveClient = {
			url: "pglite",
			query: async <T>(text: string, values?: readonly unknown[]) =>
				(await db.query(text.replaceAll("::vector", ""), values as unknown[])).rows as T[],
			end: async () => {},
		};
		const chunk = (index: number, body: string) =>
			db.query(
				"insert into memory_chunks (id, session_path, kind, chunk_index, body) values ($1,'/s','chunk',$2,$3)",
				[`r${index}`, index, body],
			);
		return { db, client, chunk };
	}
	/** Refuses every text starting with `bad` as input; answers the rest. */
	function embedder() {
		const asked: string[] = [];
		const embed = async (body: string) => {
			asked.push(body);
			if (body.startsWith("bad")) throw new EmbeddingApiError("input is too long", 400);
			return [1];
		};
		return { asked, embed };
	}

	it("records it in the store, never asks again, and still reaches older rows", async () => {
		const { db, client, chunk } = await store();
		await chunk(0, "old");
		for (let i = 1; i <= ARCHIVE_REPAIR_BATCH; i++) await chunk(i, `bad ${i}`);
		const { asked, embed } = embedder();
		expect(await archiveRepairChunks(client, "/s", embed)).toBe(0);
		expect(await archiveRepairChunks(client, "/s", embed)).toBe(1);
		expect(await archiveRepairChunks(client, "/s", embed)).toBe(0);
		expect(asked.filter(body => body.startsWith("bad"))).toHaveLength(ARCHIVE_REPAIR_BATCH);
		// Another process reads the same verdict: it is in the store, not in this one's memory.
		const failed = await db.query("select name from public.omp_archive_claims where name like 'embed-rejected:%'");
		expect(failed.rows).toHaveLength(ARCHIVE_REPAIR_BATCH);
		// Nothing is added to the shared schema beyond the claims table the store already has.
		const tables = await db.query("select tablename from pg_tables where schemaname = 'public' order by 1");
		expect(tables.rows).toEqual([{ tablename: "memory_chunks" }, { tablename: "omp_archive_claims" }]);
		await db.close();
	});

	it("keeps a chunk pending after a 400 that does not name the input", async () => {
		const { db, client, chunk } = await store();
		await chunk(0, "b");
		const misrouted = async (): Promise<number[]> => {
			throw new EmbeddingApiError("no such model", 400);
		};
		expect(await archiveRepairChunks(client, "/s", misrouted)).toBe(0);
		expect(await archiveRepairChunks(client, "/s", embedder().embed)).toBe(1);
		await db.close();
	});

	it("keeps a chunk pending while the route refuses every text as input", async () => {
		const { db, client, chunk } = await store();
		await chunk(0, "b");
		const broken = async (): Promise<number[]> => {
			throw new EmbeddingApiError("unsupported input_type", 400);
		};
		expect(await archiveRepairChunks(client, "/s", broken)).toBe(0);
		expect(await archiveRepairChunks(client, "/s", embedder().embed)).toBe(1);
		await db.close();
	});

	it("stops consolidation from re-embedding a rejected fact", async () => {
		const { db, client } = await store();
		await db.exec("insert into memory_chunks (id, kind, occurred_at, body) values ('f', 'fact', now(), 'bad fact')");
		const { asked, embed } = embedder();
		const run = () => archiveConsolidateFacts({ client, embed, combine: async () => undefined });
		await run();
		await run();
		expect(asked.filter(body => body === "bad fact")).toHaveLength(1);
		await db.close();
	});
});
