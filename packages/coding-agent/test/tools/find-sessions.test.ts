import { describe, expect, it } from "bun:test";
import type { ArchiveClient } from "../../src/memory-backend/archive/client";
import {
	describeTranscript,
	formatSessionRecall,
	hasRankingSignal,
	lexicalTerms,
	lookupSession,
	parseSessionRef,
	parseSince,
	recallSessions,
} from "../../src/memory-backend/archive/sessions";
import { openGatewayEmbedder } from "../../src/memory-backend/archive/gateway-embed";
import { inferFindMode, resolveFindCall } from "../../src/tools/jfind/modes";

const NOW = new Date("2026-12-23T16:00:00Z");
const OMP_PATH = (id: string, stamp: string) => `/home/z/.omp/agent/sessions/-tmp/${stamp}_${id}.jsonl`;
const SESSION_A = "01a2a358-4483-7000-8000-000000000001";
const SESSION_B = "01a2a346-6e46-73a2-9233-c15fc6511549";

interface FakeRow {
	id: string;
	session_path: string;
	source: string;
	repository: string | null;
	scope: string | null;
	kind: "fact" | "chunk";
	occurred_at: string;
	chunk_index: number | null;
	body: string;
	origin_session: string | null;
}

function row(partial: Partial<FakeRow> & Pick<FakeRow, "id" | "body">): FakeRow {
	return {
		session_path: OMP_PATH(SESSION_A, "2026-12-23T14-40-00-000Z"),
		source: "omp",
		repository: "evident-output",
		scope: "personal",
		kind: "chunk",
		occurred_at: "2026-12-23T14:40:00Z",
		chunk_index: 0,
		origin_session: null,
		...partial,
	};
}

/** Answers by statement shape: lexical, fact-vector, ANN, history probe, id lookup. */
function fakeClient(rows: {
	lexical?: FakeRow[];
	vector?: FakeRow[];
	lookup?: FakeRow[];
	recent?: FakeRow[];
	history?: { id: string; superseded_at: string }[];
}): { client: ArchiveClient; seen: { text: string; values: readonly unknown[] }[] } {
	const seen: { text: string; values: readonly unknown[] }[] = [];
	const client: ArchiveClient = {
		url: "fake",
		async query<T>(text: string, values: readonly unknown[] = []): Promise<T[]> {
			seen.push({ text, values });
			if (text.includes("to_regclass")) return [{ present: rows.history !== undefined }] as T[];
			if (text.includes("memory_fact_history")) return (rows.history ?? []) as T[];
			if (text.includes("to_bm25query")) {
				const kind = text.includes("kind = 'fact'") ? "fact" : "chunk";
				return (rows.lexical ?? []).filter(r => r.kind === kind) as T[];
			}
			if (text.includes("<=>")) {
				const facts = text.includes("kind = 'fact'");
				return (rows.vector ?? []).filter(r => (r.kind === "fact") === facts) as T[];
			}
			if (text.includes("recent sessions")) return (rows.recent ?? []) as T[];
			if (text.includes("session_path like")) return (rows.lookup ?? []) as T[];
			throw new Error(`unexpected query: ${text.slice(0, 80)}`);
		},
		async end() {},
	};
	return { client, seen };
}

const deps = (client: ArchiveClient) => ({ client, now: () => NOW });

describe("lexicalTerms", () => {
	it("drops words that describe looking for a session so they cannot match every chunk", () => {
		const terms = lexicalTerms("find the session where we cloned the mise fork and mise dot was slow");
		expect(terms).toContain("'mise'");
		expect(terms).toContain("'fork'");
		expect(terms).toContain("'slow'");
		for (const meta of ["find", "session", "where", "the", "we"]) expect(terms).not.toContain(`'${meta}'`);
		expect(terms.split(" | ").length).toBe(new Set(terms.split(" | ")).size);
	});

	it("keeps the query intact when every word is a meta word", () => {
		expect(lexicalTerms("find the session")).toBe("'find' | 'the' | 'session'");
	});

	it("splits identifiers into parts and never lets a quote or operator reach the tsquery", () => {
		const terms = lexicalTerms("grok_xai it's 'x' | !y & (z)", ["SESSIONS_DB_URL"]);
		expect(terms).toContain("'grok_xai'");
		expect(terms).toContain("'grok'");
		for (const term of terms.split(" | ")) expect(term).toMatch(/^'[a-z0-9_+#.-]+'$/);
		expect(terms).toContain("'sessions_db_url'");
	});
});

describe("parseSince", () => {
	it("reads relative windows and dates, and rejects anything else", () => {
		expect(parseSince("7d", NOW)).toBe("2026-12-16T16:00:00.000Z");
		expect(parseSince("12h", NOW)).toBe("2026-12-23T04:00:00.000Z");
		expect(parseSince("2026-12-01")).toBe("2026-12-01T00:00:00.000Z");
		expect(() => parseSince("last tuesday-ish")).toThrow("`since` must be like");
	});
});

describe("hasRankingSignal", () => {
	it("refuses a flat tail and accepts a separated or short list", () => {
		const flat = Array.from({ length: 10 }, (_, i) => ({ score: 1 - i * 0.001 }));
		expect(hasRankingSignal(flat, 10)).toBe(false);
		const separated = [{ score: 1 }, ...Array.from({ length: 9 }, () => ({ score: 0.2 }))];
		expect(hasRankingSignal(separated, 10)).toBe(true);
		expect(hasRankingSignal(flat.slice(0, 3), 10)).toBe(true);
	});
});

describe("session ids", () => {
	it("reads the id, project and start time out of an omp transcript path", () => {
		expect(
			describeTranscript({ source: "omp", session_path: OMP_PATH(SESSION_A, "2026-12-23T14-40-00-123Z") }),
		).toEqual({
			id: SESSION_A,
			project: "-tmp",
			startedAt: "2026-12-23T14:40:00.123Z",
		});
	});

	it("accepts full ids, prefixes of eight characters or more, and harness-qualified refs", () => {
		expect(parseSessionRef(SESSION_A)).toEqual({ prefix: SESSION_A });
		expect(parseSessionRef("omp:01a2a358")).toEqual({ harness: "omp", prefix: "01a2a358" });
		expect(parseSessionRef("01a2a358-4483")).toEqual({ prefix: "01a2a358-4483" });
		expect(parseSessionRef("01a2a3")).toBeUndefined();
		expect(parseSessionRef("clone our mise fork")).toBeUndefined();
	});
});

describe("recallSessions", () => {
	// Canary: "find the session where we cloned our mise fork and evaluated why mise dot is slow".
	it("groups chunks by session, names the resume command and quotes the matching text", async () => {
		const a1 = row({
			id: "c1",
			body: "[role: user] Please clone our mise fork. I notice that mise dot is really slow.",
		});
		const a2 = row({
			id: "c2",
			chunk_index: 1,
			body: "[role: assistant] mise dot status takes 40s because of a full tree scan.",
		});
		const b1 = row({
			id: "c3",
			session_path: OMP_PATH(SESSION_B, "2026-12-23T14-20-31-686Z"),
			occurred_at: "2026-12-23T14:20:00Z",
			body: "[role: user] unrelated mise note",
		});
		const { client } = fakeClient({ lexical: [a1, a2, b1], vector: [a1] });
		const result = await recallSessions(
			{ query: "find the session where we cloned our mise fork and evaluated why mise dot is slow", limit: 5 },
			{ ...deps(client), embed: async () => Array.from({ length: 1536 }, () => 0.01) },
		);
		expect(result.sessions.map(s => s.id)).toEqual([SESSION_A, SESSION_B]);
		const top = result.sessions[0]!;
		expect(top.resume).toBe(`omp --resume ${SESSION_A}`);
		expect(top.snippets.length).toBe(2);
		expect(top.snippets[0]!.text).toContain("mise");
		expect(result.arms.lexical.used && result.arms.vector.used).toBe(true);
		expect(formatSessionRecall(result)).toContain(`omp:${SESSION_A}`);
	});

	it("lists the most recent sessions when no query is given, newest first", async () => {
		const newer = row({
			id: "r2",
			occurred_at: "2026-12-23T15:10:00Z",
			chunk_index: 4,
			body: "[role: assistant] latest work on the release",
		});
		const older = row({
			id: "r1",
			session_path: OMP_PATH(SESSION_B, "2026-12-23T14-20-31-686Z"),
			occurred_at: "2026-12-23T14:20:00Z",
			body: "[role: user] earlier session",
		});
		const { client, seen } = fakeClient({ recent: [newer, older] });
		const result = await recallSessions(
			{ query: "", scope: "personal", since: "2026-12-20T00:00:00.000Z", limit: 5 },
			deps(client),
		);
		expect(result.recent).toBe(true);
		expect(result.degraded).toBeUndefined();
		expect(result.sessions.map(s => s.id)).toEqual([SESSION_A, SESSION_B]);
		expect(result.sessions[0]?.resume).toBe(`omp --resume ${SESSION_A}`);
		expect(result.arms.lexical.used).toBe(false);
		const sql = seen.find(q => q.text.includes("recent sessions"));
		expect(sql?.values).toEqual(["infinity", null, "2026-12-20T00:00:00.000Z", "personal", 5]);
		const text = formatSessionRecall(result);
		expect(text).toContain("2 most recent session(s) since 2026-12-20");
		expect(text).not.toContain('for ""');
	});

	it("looks back 14 days lexically unless since is given, and says so", async () => {
		const { client, seen } = fakeClient({ lexical: [row({ id: "c1", body: "mise dot is slow" })] });
		const narrow = await recallSessions({ query: "mise dot slow" }, deps(client));
		expect(narrow.lexicalSince).toBe("2026-12-09T16:00:00.000Z");
		expect(seen.some(q => q.values.includes("2026-12-09T16:00:00.000Z"))).toBe(true);
		const wide = await recallSessions({ query: "mise dot slow", since: "2026-09-01T00:00:00.000Z" }, deps(client));
		expect(wide.lexicalSince).toBe("2026-09-01T00:00:00.000Z");
		expect(narrow.arms.vector.used).toBe(false);
		expect(narrow.arms.vector.reason).toContain("no embedding provider");
	});

	it("keeps the repository filter hard and never passes a memory it cannot trust", async () => {
		const polluted = row({ id: "p1", body: "<memory id=1>mise dot slow</memory>" });
		const typedExpired = row({
			id: "t1",
			kind: "fact",
			body: JSON.stringify({
				memory_record: 1,
				content: "mise dot is fast now",
				metadata: {
					subject: "mise",
					valid_from: "2026-01-01T00:00:00Z",
					valid_to: "2026-02-01T00:00:00Z",
					source_ids: [],
				},
			}),
		});
		const ok = row({ id: "c1", body: "mise dot is slow because of scanning" });
		const { client, seen } = fakeClient({ lexical: [polluted, typedExpired, ok] });
		const result = await recallSessions({ query: "mise dot slow", repository: "evident-output" }, deps(client));
		expect(result.memories).toEqual([]);
		expect(result.sessions.flatMap(s => s.snippets.map(sn => sn.text)).join(" ")).not.toContain("<memory");
		expect(seen.some(q => q.text.includes("repository = $"))).toBe(true);
	});

	it("drops a memory whose cited source was superseded before the as-of instant", async () => {
		const fact = row({
			id: "f1",
			kind: "fact",
			session_path: "memory",
			body: JSON.stringify({
				memory_record: 1,
				content: "mise dot uses a polling watcher",
				metadata: { subject: "mise", valid_from: "2026-12-01T00:00:00Z", valid_to: null, source_ids: ["mem-old"] },
			}),
		});
		const chunk = row({ id: "c1", body: "mise dot polling watcher" });
		const retired = fakeClient({
			lexical: [fact, chunk],
			history: [{ id: "mem-old", superseded_at: "2026-12-10T00:00:00Z" }],
		});
		expect((await recallSessions({ query: "mise dot polling watcher" }, deps(retired.client))).memories).toEqual([]);
		const before = await recallSessions(
			{ query: "mise dot polling watcher", asOf: "2026-12-05T00:00:00.000Z" },
			deps(retired.client),
		);
		expect(before.memories.map(m => m.id)).toEqual(["f1"]);
	});

	it("returns nothing when the top hits are indistinguishable from the tail", async () => {
		const flat = Array.from({ length: 6 }, (_, i) =>
			row({
				id: `c${i}`,
				session_path: OMP_PATH(`01a2a3${i}0-0000-7000-8000-00000000000${i}`, "2026-12-23T14-40-00-000Z"),
				occurred_at: `2026-12-23T14:4${i}:00Z`,
				body: "[role: user] session notes about things",
			}),
		);
		const { client } = fakeClient({ lexical: flat });
		const result = await recallSessions({ query: "things", limit: 5 }, deps(client));
		expect(result.sessions).toEqual([]);
		expect(result.reason).toContain("no ranking signal");
	});

	it("returns lexical-only hits that contain every query word even when their ranks are flat", async () => {
		const flat = Array.from({ length: 6 }, (_, i) =>
			row({
				id: `m${i}`,
				session_path: OMP_PATH(`01a2a3${i}0-0000-7000-8000-00000000000${i}`, "2026-12-23T14-40-00-000Z"),
				occurred_at: `2026-12-23T14:4${i}:00Z`,
				body: "[role: user] mise dot is slow",
			}),
		);
		const { client } = fakeClient({ lexical: flat });
		const result = await recallSessions({ query: "mise dot slow", limit: 5 }, deps(client));
		expect(result.reason).toBeUndefined();
		expect(result.sessions.length).toBe(5);
	});

	it("matches an underscored identifier in the query against the words of the row", async () => {
		const hit = row({ id: "u1", body: "[role: user] the memory_search tool does recall of sessions" });
		const noise = Array.from({ length: 5 }, (_, i) =>
			row({
				id: `n${i}`,
				session_path: OMP_PATH(`01a2a3${i}0-0000-7000-8000-00000000000${i}`, "2026-12-23T14-40-00-000Z"),
				body: "[role: user] unrelated recall of dates",
			}),
		);
		const { client } = fakeClient({ lexical: [...noise, hit] });
		const result = await recallSessions({ query: "recall memory_search", limit: 5 }, deps(client));
		expect(result.sessions.map(s => s.id)).toEqual([SESSION_A]);
	});

	it("binds the scope filter on both lexical queries: facts read the bank and global, chunks only the bank", async () => {
		const { client, seen } = fakeClient({ lexical: [row({ id: "s1", scope: "sah", body: "mise dot is slow" })] });
		await recallSessions({ query: "mise dot slow", scope: "sah" }, deps(client));
		const facts = seen.find(q => q.text.includes("kind = 'fact'") && q.text.includes("to_bm25query"))!;
		const chunks = seen.find(q => q.text.includes("kind = 'chunk'") && q.text.includes("to_bm25query"))!;
		expect(facts.values[5]).toBe("{sah,global}");
		expect(chunks.values[6]).toBe("sah");
		seen.length = 0;
		await recallSessions({ query: "mise dot slow", scope: "global" }, deps(client));
		expect(seen.find(q => q.text.includes("kind = 'fact'") && q.text.includes("to_bm25query"))!.values[5]).toBe(
			"{global}",
		);
		seen.length = 0;
		await recallSessions({ query: "mise dot slow" }, deps(client));
		expect(seen.find(q => q.text.includes("kind = 'fact'") && q.text.includes("to_bm25query"))!.values[5]).toBeNull();
	});

	it("drops nearest-neighbour chunks from another workspace bank", async () => {
		const mine = row({ id: "v1", scope: "sah", body: "[role: user] mise dot is slow" });
		const theirs = row({
			id: "v2",
			scope: "zysys",
			session_path: OMP_PATH(SESSION_B, "2026-12-23T14-20-31-686Z"),
			body: "[role: user] mise dot is slow",
		});
		const { client } = fakeClient({ vector: [theirs, mine] });
		const result = await recallSessions(
			{ query: "mise dot slow", scope: "sah" },
			{ ...deps(client), embed: async () => Array.from({ length: 1536 }, () => 0.01) },
		);
		expect(result.sessions.map(s => s.id)).toEqual([SESSION_A]);
	});

	it("reports an unreachable store as unavailable, not as absence", async () => {
		const client: ArchiveClient = {
			url: "fake",
			query: async () => {
				throw new Error("connection refused");
			},
			end: async () => {},
		};
		const result = await recallSessions({ query: "mise dot slow" }, deps(client));
		expect(result.degraded).toBe(true);
		expect(formatSessionRecall(result)).toContain("not evidence of absence");
	});
});

describe("lookupSession", () => {
	it("finds one session by prefix within weeks of its UUIDv7 timestamp and returns its first prompt", async () => {
		const rows = [
			row({ id: "l1", chunk_index: 0, body: "[role: user] Problem. I had @slow selected for a model" }),
			row({ id: "l2", chunk_index: 1, body: "[role: assistant] looking" }),
		];
		const { client, seen } = fakeClient({ lookup: rows });
		const found = await lookupSession(client, "omp:01a2a358", NOW);
		expect(found.session?.id).toBe(SESSION_A);
		expect(found.session?.chunks).toBe(2);
		expect(found.session?.firstPrompt).toContain("@slow");
		expect(seen[0]!.text).toContain("occurred_at >= $2");
		expect(seen[0]!.values[0]).toBe("%01a2a358%");
	});

	it("names ambiguity and absence instead of guessing", async () => {
		const two = [
			row({ id: "a", body: "x" }),
			row({ id: "b", session_path: OMP_PATH(SESSION_B, "2026-12-23T14-20-31-686Z"), body: "y" }),
		];
		expect((await lookupSession(fakeClient({ lookup: two }).client, "01a2a3", NOW)).reason).toContain(
			"not a session id",
		);
		expect((await lookupSession(fakeClient({ lookup: two }).client, "01a2a358", NOW)).reason).toContain("ambiguous");
		expect((await lookupSession(fakeClient({ lookup: [] }).client, "01a2a358", NOW)).reason).toContain(
			"no archived session",
		);
	});
});

describe("find mode inference", () => {
	it("accepts sessions: true without query as recent sessions and keeps query search intact", () => {
		expect(inferFindMode({ sessions: true, query: "mise dot slow" })).toBe("sessions");
		expect(inferFindMode({ sessions: true })).toBe("sessions");
		expect(inferFindMode({ session: "01a2a358" })).toBe("sessions");
		expect(resolveFindCall({ sessions: true, query: "mise", scope: "sah" }).notes).toEqual([]);
		expect(resolveFindCall({ sessions: true }).mode).toBe("sessions");
		expect(resolveFindCall({ sessions: true, since: "2m", scope: "personal" }).notes).toEqual([]);
		expect(inferFindMode({ query: "mise dot slow" })).toBe("semantic");
		expect(() => resolveFindCall({})).toThrow("`query`");
	});

	it("reports arguments that do not apply to session search", () => {
		const { mode, notes } = resolveFindCall({ sessions: true, query: "mise", glob: "*.ts" });
		expect(mode).toBe("sessions");
		expect(notes.join("\n")).toContain("`glob` does not apply to sessions mode");
	});
});

describe("openGatewayEmbedder", () => {
	const vector = Array.from({ length: 1536 }, (_, i) => i / 1536);
	const ok = (body: unknown = { data: [{ embedding: vector }] }) =>
		new Response(JSON.stringify(body), { status: 200 }) as Response;

	it("posts the query to the gateway with the caller's bearer and returns the vector", async () => {
		const calls: { url: string; auth: string | null; body: string }[] = [];
		const embed = openGatewayEmbedder({
			env: { AUTH_GATEWAY_TOKEN: " tok ", AUTH_GATEWAY_URL: "http://gw.test:4000/" },
			fetch: (async (url: string, init: RequestInit) => {
				calls.push({
					url,
					auth: new Headers(init.headers).get("authorization"),
					body: String(init.body),
				});
				return ok();
			}) as unknown as typeof fetch,
		});
		expect(await embed("  mise dot slow  ")).toEqual(vector);
		expect(calls).toEqual([
			{
				url: "http://gw.test:4000/v1/embeddings",
				auth: "Bearer tok",
				body: JSON.stringify({ model: "openai/text-embedding-3-small", input: ["mise dot slow"] }),
			},
		]);
	});

	it("never reads a provider key: without a gateway identity it answers undefined and sends nothing", async () => {
		let sent = 0;
		const embed = openGatewayEmbedder({
			env: { OPENROUTER_API_KEY: "sk-nope", SYSTEM_ONE_API_KEY: "sk-nope" },
			fetch: (async () => {
				sent++;
				return ok();
			}) as unknown as typeof fetch,
		});
		expect(await embed("mise dot slow")).toBeUndefined();
		expect(sent).toBe(0);
	});

	it("refuses a vector of the wrong width and a failed response instead of ranking on them", async () => {
		const env = { AUTH_GATEWAY_TOKEN: "tok" };
		const short = openGatewayEmbedder({
			env,
			fetch: (async () => ok({ data: [{ embedding: [1, 2] }] })) as unknown as typeof fetch,
		});
		await expect(short("q")).rejects.toThrow("invalid vector");
		const down = openGatewayEmbedder({
			env,
			fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
		});
		await expect(down("q")).rejects.toThrow("HTTP 503");
	});
});
