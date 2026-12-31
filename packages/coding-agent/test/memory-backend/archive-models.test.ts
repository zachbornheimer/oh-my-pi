import { describe, expect, it } from "bun:test";
import { EmbeddingApiError } from "@oh-my-pi/pi-ai/embeddings";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "../../src/config/settings";
import { createArchiveBackend } from "../../src/memory-backend/archive/backend";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import { maybeScheduleDailyConsolidation } from "../../src/memory-backend/archive/consolidate";
import { openArchiveHaikuCombiner, openArchiveJevJudge } from "../../src/memory-backend/archive/openrouter";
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

describe("archiveRepairChunks on a text the route rejects", () => {
	it("asks once per process and does not let rejected rows hide older ones", async () => {
		const rows = Array.from({ length: ARCHIVE_REPAIR_BATCH + 1 }, (_, i) => ({ id: `r${i}`, body: `body ${i}` }));
		const client: ArchiveClient = {
			url: "fake",
			query: async <T>(text: string, values: readonly unknown[] = []) =>
				(text.startsWith("select") ? rows.slice(0, values[1] as number) : [{}]) as T[],
			end: async () => {},
		};
		const asked: string[] = [];
		const embed = async (body: string) => {
			asked.push(body);
			if (body !== `body ${ARCHIVE_REPAIR_BATCH}`) throw new EmbeddingApiError("too long", 400);
			return [1];
		};
		expect(await archiveRepairChunks(client, "/s/rejected.jsonl", embed)).toBe(0);
		expect(await archiveRepairChunks(client, "/s/rejected.jsonl", embed)).toBe(1);
		expect(asked).toHaveLength(ARCHIVE_REPAIR_BATCH + 1);
	});

	it("keeps retrying after a 400 that does not name the input", async () => {
		const client: ArchiveClient = {
			url: "fake",
			query: async <T>(text: string) => (text.startsWith("select") ? [{ id: "r", body: "b" }] : [{}]) as T[],
			end: async () => {},
		};
		let asked = 0;
		const embed = async () => {
			if (++asked === 1) throw new EmbeddingApiError("no such model", 400);
			return [1];
		};
		expect(await archiveRepairChunks(client, "/s/misrouted.jsonl", embed)).toBe(0);
		expect(await archiveRepairChunks(client, "/s/misrouted.jsonl", embed)).toBe(1);
	});
});
