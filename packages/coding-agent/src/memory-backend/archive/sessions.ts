/**
 * Session recall over `public.memory_chunks`: find the past sessions (and distilled memories) a concept belongs to.
 *
 * Supersedes the standalone `memory_search` tool and keeps all of its behaviour: a lexical arm (BM25 over the
 * generated tsvector) and a cosine arm (`memory_chunks_ann`) fused by reciprocal rank, distilled facts boosted,
 * soft repository/scope boosts, a hard `repository` filter, `as_of` reads, typed-memory validity windows,
 * source retraction, polluted-body removal, and the no-ranking-signal gate.
 *
 * It adds what a "which session was that?" question needs: chunks are grouped into sessions with an id, a
 * harness, a start time and a resume line; a session id or prefix is looked up directly; meta words in the
 * query ("find the session where we...") do not reach the lexical arm; and the lexical arm is time-bounded so a
 * query answers in seconds instead of scanning every chunk ever written. The cosine arm always covers all time.
 */
import type { ArchiveClient } from "./client";
import { ARCHIVE_EMBEDDING_DIMENSION } from "./openrouter";
import {
	decodeTypedMemory,
	retractedRecordIds,
	typedMemoryCurrent,
	typedMemoryCurrentSql,
	type TypedMemory,
} from "./typed-memory";

export const SESSION_DEFAULT_LIMIT = 8;
export const SESSION_MAX_LIMIT = 50;
/** Chunks pulled per arm before fusion. */
export const SESSION_ARM_DEPTH = 40;
/** How far back the lexical arm ranks chunks unless the caller names `since`; the cosine arm is unbounded. */
export const SESSION_LEXICAL_WINDOW_DAYS = 14;
/** Wall-clock budget for one recall; an arm that misses it is reported, not awaited. */
export const SESSION_DEADLINE_MS = 25_000;
const EMBED_TIMEOUT_MS = 3_000;
const RRF_K = 60;
const FACT_BOOST = 1.25;
const REPO_BOOST = 1.15;
const SCOPE_BOOST = 1.05;
/** The ANN index cannot serve filters, so the cosine arm over-fetches and filters here. */
const VECTOR_OVERFETCH = 8;
const NO_SIGNAL_RATIO = 0.75;
const EVIDENCE_CHARS = 4000;
const EVIDENCE_PAYLOAD_CHARS = 16000;
const MAX_QUERY_TERMS = 48;
const SNIPPET_CHARS = 420;
const SNIPPETS_PER_SESSION = 3;
const LOOKUP_DAYS = 21;
export const NO_SIGNAL_REASON =
	"no ranking signal: the top hits score too close together to fill limit, so nothing was returned";

/** Words that describe the act of looking for a session, not its content. They would match every chunk. */
const META_WORDS = new Set<string>([
	"find",
	"finding",
	"found",
	"session",
	"sessions",
	"transcript",
	"transcripts",
	"conversation",
	"conversations",
	"thread",
	"threads",
	"chat",
	"chats",
	"resume",
	"earlier",
	"previous",
	"previously",
	"past",
	"last",
	"recent",
	"recently",
	"week",
	"weeks",
	"days",
	"day",
	"ago",
	"where",
	"when",
	"which",
	"what",
	"that",
	"this",
	"the",
	"we",
	"our",
	"you",
	"i",
	"me",
	"my",
	"about",
	"regarding",
	"discussed",
	"talked",
	"talk",
	"worked",
	"working",
	"work",
	"had",
	"have",
	"did",
	"was",
	"were",
	"one",
	"those",
	"please",
	"can",
	"could",
	"id",
	"command",
]);

export type MemoryScope = "sah" | "zysys" | "personal" | "global";
const SAH_REPO_RE =
	/^(?:software-automation-holdings|zyins|eapp-|rapidsign|isa-|isacrm|bpp|best-plan-pro|wp-bestplanpro|wp-breakthrough-pro|ninja-quoter|freefexquoter|sah-|zach-factory|carrier-|zdrm-|gc-design-author|gc-review-synthesizer)/i;
const ZYSYS_REPO_RE = /^(?:webmaster|isjac|zbm|zysys|zwsip|book-bestie|site-probes|site-status|ric-craig-insurance)/i;

/** The workspace bank a caller's directory (and optional repository) belongs to. */
export function inferMemoryScope(cwd: string, repository?: string): MemoryScope {
	if (/Software-Automation-Holdings/i.test(cwd)) return "sah";
	if (/\/(?:Developer|Dropbox)\/Zysys(?:\/|$)/i.test(cwd) || /-(?:Developer|Dropbox)-Zysys/i.test(cwd)) return "zysys";
	const isWorktree = /\/\.worktrees\//i.test(cwd) || /-\.worktrees-/i.test(cwd);
	if (!isWorktree && (/\/Developer\/Personal(?:\/|$)/i.test(cwd) || /-Developer-Personal/i.test(cwd)))
		return "personal";
	const repo = repository?.trim() ?? "";
	if (SAH_REPO_RE.test(repo)) return "sah";
	if (ZYSYS_REPO_RE.test(repo)) return "zysys";
	if (isWorktree) {
		const base = cwd.split(/\/\.worktrees\/|-\.worktrees-/i).at(-1) ?? "";
		if (SAH_REPO_RE.test(base)) return "sah";
		if (ZYSYS_REPO_RE.test(base)) return "zysys";
	}
	return "personal";
}

export interface ArmReport {
	used: boolean;
	count: number;
	reason?: string;
}

export interface SessionSnippet {
	at: string;
	text: string;
}

export interface SessionHit {
	/** The session's own id (uuid), when the transcript path carries one. */
	id?: string;
	/** Harness that wrote the transcript: `omp`, `claude`, `codex`, `grok`. */
	harness: string;
	/** Directory the harness filed the session under, e.g. `-Developer-Personal-evident-output`. */
	project?: string;
	repository?: string;
	/** Transcript path as the archive recorded it (it may be from another host). */
	path: string;
	startedAt?: string;
	lastMatchAt: string;
	score: number;
	snippets: SessionSnippet[];
	/** What to run to continue the session, or how to read it when the harness has no resume. */
	resume: string;
}

export interface MemoryHit {
	id: string;
	score: number;
	at: string;
	repository?: string;
	scope?: string;
	kind?: string;
	/** Session the distilled memory came from, when recorded. */
	session?: string;
	text: string;
	metadata?: { subject: string; valid_from: string; valid_to: string | null; source_ids: string[] };
}

export interface SessionRecall {
	query: string;
	sessions: SessionHit[];
	memories: MemoryHit[];
	arms: { lexical: ArmReport; vector: ArmReport };
	/** How far back the lexical arm looked, in ISO form; the cosine arm is unbounded. */
	lexicalSince?: string;
	scope: MemoryScope;
	/** Set when no `query` was given and the most recent sessions in the window were listed instead. */
	recent?: boolean;
	degraded?: boolean;
	reason?: string;
}

export interface SessionRecallRequest {
	query: string;
	/** Extra literal terms for the lexical arm only. */
	keywords?: readonly string[];
	limit?: number;
	/** Hard filter: sessions that worked in this repository (its directory name). */
	repository?: string;
	/** Hard filter: this workspace bank (and `global` facts); other banks are never read. */
	scope?: MemoryScope;
	/** ISO instant: read the store as it stood then, newest first. */
	asOf?: string;
	/** ISO instant: both arms ignore anything older. Widens the lexical window too. */
	since?: string;
	/** Soft context; never filters. */
	context?: { cwd?: string; repository?: string };
}

export interface SessionRecallDeps {
	client: ArchiveClient;
	embed?: (query: string, signal?: AbortSignal) => Promise<readonly number[] | undefined>;
	signal?: AbortSignal;
	now?: () => Date;
	deadlineMs?: number;
}

interface Row {
	id: string;
	session_path: string;
	source: string;
	repository: string | null;
	scope?: string | null;
	kind: "fact" | "chunk";
	occurred_at: Date | string;
	chunk_index?: number | null;
	body: string;
	origin_session?: string | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** No query: newest sessions first, honoring the same filters as a query search without running either arm. */
async function listRecentSessions(
	request: SessionRecallRequest,
	deps: SessionRecallDeps,
	context: { limit: number; lexicalSince: string; scope: MemoryScope },
): Promise<SessionRecall> {
	const { limit, lexicalSince, scope } = context;
	const reason = "no query (recent sessions listed)";
	const arms = { lexical: { used: false, count: 0, reason }, vector: { used: false, count: 0, reason } };
	const filters: Filters = {
		...(request.repository === undefined ? {} : { repository: request.repository }),
		...(request.scope === undefined ? {} : { scope: request.scope }),
		...(request.asOf === undefined ? {} : { asOf: request.asOf }),
	};
	const [, upper, repository, , chunkScope] = boundFilters(filters);
	let rows: Row[];
	try {
		rows = await deps.client.query<Row>(RECENT_SQL, [upper, repository, lexicalSince, chunkScope, limit]);
	} catch (error) {
		return {
			query: "",
			sessions: [],
			memories: [],
			arms,
			lexicalSince,
			scope,
			recent: true,
			degraded: true,
			reason: messageOf(error),
		};
	}
	const sessions: SessionHit[] = rows.slice(0, limit).map(row => {
		const info = describeTranscript(row);
		return {
			...(info.id ? { id: info.id } : {}),
			harness: row.source,
			...(info.project ? { project: info.project } : {}),
			...(row.repository ? { repository: row.repository } : {}),
			path: row.session_path,
			...(info.startedAt ? { startedAt: info.startedAt } : {}),
			lastMatchAt: instantOf(row.occurred_at),
			score: 1,
			snippets: [{ at: instantOf(row.occurred_at), text: snippetOf(row.body, []) }],
			resume: resumeLine(row.source, info.id, row.session_path),
		};
	});
	return {
		query: "",
		sessions,
		memories: [],
		arms,
		lexicalSince,
		scope,
		recent: true,
		...(sessions.length === 0 ? { reason: "no archived sessions in this window" } : {}),
	};
}
const instantOf = (value: Date | string): string => new Date(value).toISOString();
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const FILE_STAMP = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/;

/**
 * The query as the lexical arm reads it: lexemes OR'd (AND returns nothing for a question), with the words that
 * only describe looking for a session removed. If nothing is left the unfiltered words are used.
 */
export function lexicalTerms(query: string, keywords: readonly string[] = []): string {
	const collect = (skipMeta: boolean): string[] => {
		const seen = new Set<string>();
		const terms: string[] = [];
		const text = [query, ...keywords].join(" ").toLowerCase();
		for (const word of text.match(/[a-z0-9][a-z0-9_+#.-]*/g) ?? []) {
			const term = word.replace(/[.+#-]+$/, "");
			if (term.length < 2 && !/^[0-9]+$/.test(term)) continue;
			const subparts = /[_.-]/.test(term)
				? term.split(/[_.-]+/).filter(part => part.length >= 2 || /^[0-9]+$/.test(part))
				: [];
			for (const part of subparts.length > 0 ? [term, ...subparts] : [term]) {
				if (seen.has(part) || (skipMeta && META_WORDS.has(part))) continue;
				seen.add(part);
				terms.push(`'${part.replace(/'/g, "''")}'`);
				if (terms.length >= MAX_QUERY_TERMS) return terms;
			}
		}
		return terms;
	};
	const filtered = collect(true);
	return (filtered.length > 0 ? filtered : collect(false)).join(" | ");
}

/** Each arm votes `1 / (k + rank)`; the sum is the score. */
export function fuseByReciprocalRank(arms: readonly (readonly string[])[], k: number = RRF_K): Map<string, number> {
	const fused = new Map<string, number>();
	for (const arm of arms)
		for (const [index, id] of arm.entries()) fused.set(id, (fused.get(id) ?? 0) + 1 / (k + index + 1));
	return fused;
}

/** True when the score-sorted list separates a real hit from the tail, or is shorter than `limit`. */
export function hasRankingSignal(
	byScore: readonly { score: number }[],
	limit: number,
	ratio = NO_SIGNAL_RATIO,
): boolean {
	if (byScore.length < limit || limit < 2) return true;
	const top = byScore[0]?.score ?? 0;
	const tail = byScore[limit - 1]?.score ?? 0;
	return top > 0 && tail / top < ratio;
}

function isPollutedBody(raw: string): boolean {
	const body = raw.trim();
	return (
		!body ||
		body.includes("<memory ") ||
		body.includes("<memories>") ||
		body.includes("&lt;memory ") ||
		body.includes("<system-context") ||
		body.includes("</system-context>")
	);
}

const isDistilledFact = (row: Row): boolean => row.kind === "fact" && !/^fact-(?:dp|asst)-/.test(row.id);

/** `7d`, `12h`, `3w`, `2m` relative to `now`, or any date `Date.parse` reads. Throws on anything else. */
export function parseSince(value: string, now: Date = new Date()): string {
	const relative = /^(\d+)\s*([hdwm])$/i.exec(value.trim());
	if (relative) {
		const unit = { h: 3_600_000, d: 86_400_000, w: 604_800_000, m: 2_592_000_000 }[relative[2]!.toLowerCase() as "h"];
		return new Date(now.getTime() - Number(relative[1]) * unit).toISOString();
	}
	const at = Date.parse(value);
	if (Number.isNaN(at)) throw new Error(`\`since\` must be like 7d, 12h, 3w, 2m or a date, not "${value}"`);
	return new Date(at).toISOString();
}

/** The harness and id a transcript path names. */
export function describeTranscript(row: Pick<Row, "session_path" | "source">): {
	id?: string;
	project?: string;
	startedAt?: string;
} {
	const id = UUID_TAIL.exec(row.session_path)?.[1];
	const segments = row.session_path.split("/");
	const sessionsAt = segments.lastIndexOf("sessions");
	const project = sessionsAt >= 0 && sessionsAt + 2 < segments.length ? segments[sessionsAt + 1] : undefined;
	const stamp = FILE_STAMP.exec(row.session_path);
	const startedAt = stamp ? `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z` : undefined;
	return { ...(id ? { id } : {}), ...(project ? { project } : {}), ...(startedAt ? { startedAt } : {}) };
}

function resumeLine(harness: string, id: string | undefined, path: string): string {
	if (!id) return `transcript: ${path}`;
	return harness === "omp"
		? `omp --resume ${id}`
		: `read it with get_transcript { sources: ["${harness}:${id}"] } (no resume for ${harness})`;
}

/** The part of `text` around the first query word, so a hit shows why it matched. */
export function snippetOf(text: string, words: readonly string[], chars = SNIPPET_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= chars) return flat;
	const lower = flat.toLowerCase();
	let at = -1;
	for (const word of words) {
		const found = lower.indexOf(word);
		if (found >= 0 && (at < 0 || found < at)) at = found;
	}
	const start = Math.max(0, Math.min(flat.length - chars, (at < 0 ? 0 : at) - Math.floor(chars / 4)));
	return `${start > 0 ? "…" : ""}${flat.slice(start, start + chars)}${start + chars < flat.length ? "…" : ""}`;
}

interface Filters {
	repository?: string;
	/** Hard workspace filter: facts from this bank and `global`, chunks from this bank only. */
	scope?: MemoryScope;
	asOf?: string;
	/** Lower bound on `occurred_at` for chunks. */
	chunkSince?: string;
}

const SELECT_CHUNKS =
	"select id, session_path, source, repository, scope, kind, occurred_at, chunk_index, body, origin_session from public.memory_chunks";
/** The typed-memory validity window at the instant bound as `$2`. */
const CURRENT_AT_PARAM_2 = typedMemoryCurrentSql("body", "$2::timestamptz");

/**
 * Every query below is fixed text: the query, the kind, the instants, the repository and the depth are bound
 * parameters. An absent `since` binds `-infinity`, an absent `as_of` upper bound binds `infinity` and an absent
 * repository binds NULL, so the SQL never changes shape.
 */
const LEXICAL_FACT_SQL = [
	"/* to_bm25query */",
	SELECT_CHUNKS,
	"where kind = 'fact' and tsv @@ to_tsquery('english', $1)",
	`and ${CURRENT_AT_PARAM_2}`,
	"and occurred_at <= $3::timestamptz and ($4::text is null or repository = $4)",
	"and ($6::text[] is null or scope = any($6::text[]))",
	"order by ts_rank(tsv, to_tsquery('english', $1), 2) desc limit $5",
].join(" ");

const LEXICAL_CHUNK_SQL = [
	"/* to_bm25query */",
	SELECT_CHUNKS,
	"where kind = 'chunk' and tsv @@ to_tsquery('english', $1)",
	`and ${CURRENT_AT_PARAM_2}`,
	"and occurred_at <= $3::timestamptz and ($4::text is null or repository = $4)",
	"and occurred_at >= $5::timestamptz",
	"and ($7::text is null or scope = $7)",
	"order by ts_rank(tsv, to_tsquery('english', $1), 33) desc limit $6",
].join(" ");

const VECTOR_FACT_SQL = [
	SELECT_CHUNKS,
	"where kind = 'fact' and embedding is not null",
	`and ${CURRENT_AT_PARAM_2}`,
	"and occurred_at <= $3::timestamptz and ($4::text is null or repository = $4)",
	"and ($6::text[] is null or scope = any($6::text[]))",
	"order by embedding <=> $1::vector asc limit $5",
].join(" ");

// No predicate besides ORDER BY: any WHERE on the table stops `memory_chunks_ann` from serving this.
const VECTOR_NEAR_SQL = [SELECT_CHUNKS, "order by embedding <=> $1::vector asc limit $2"].join(" ");

const LOOKUP_SQL = [
	SELECT_CHUNKS,
	"where kind = 'chunk' and session_path like $1",
	"and occurred_at >= $2::timestamptz and occurred_at < $3::timestamptz",
	"order by session_path, chunk_index limit 400",
].join(" ");

/** The most recent chunk of each session in the window, newest session first. */
const RECENT_SQL = [
	"/* recent sessions */",
	"select id, session_path, source, repository, scope, kind, occurred_at, chunk_index, body, origin_session from (",
	"select id, session_path, source, repository, scope, kind, occurred_at, chunk_index, body, origin_session,",
	"row_number() over (partition by session_path order by occurred_at desc, chunk_index desc) as rn",
	"from public.memory_chunks",
	"where kind = 'chunk'",
	"and occurred_at <= $1::timestamptz",
	"and ($2::text is null or repository = $2)",
	"and occurred_at >= $3::timestamptz",
	"and ($4::text is null or scope = $4)",
	") recent where rn = 1 order by occurred_at desc limit $5",
].join(" ");

/** The instants and repository every arm binds: the validity instant, the as-of upper bound, the repository. */
function boundFilters(
	filters: Filters,
): [at: string, upper: string, repository: string | null, factScopes: string | null, chunkScope: string | null] {
	// A `global` caller reads only the `global` bank; any other scope also reads `global` facts. Chunks never cross banks.
	const { scope } = filters;
	const factScopes = scope === undefined ? null : scope === "global" ? "{global}" : `{${scope},global}`;
	const chunkScope = scope === undefined ? null : scope === "global" ? "personal" : scope;
	return [
		filters.asOf ?? new Date().toISOString(),
		filters.asOf ?? "infinity",
		filters.repository ?? null,
		factScopes,
		chunkScope,
	];
}

async function lexicalArm(client: ArchiveClient, terms: string, filters: Filters, depth: number): Promise<Row[]> {
	const [at, upper, repository, factScopes, chunkScope] = boundFilters(filters);
	const [facts, chunks] = await Promise.all([
		client.query<Row>(LEXICAL_FACT_SQL, [terms, at, upper, repository, depth, factScopes]),
		client.query<Row>(LEXICAL_CHUNK_SQL, [
			terms,
			at,
			upper,
			repository,
			filters.chunkSince ?? "-infinity",
			depth,
			chunkScope,
		]),
	]);
	return [...facts, ...chunks];
}

async function vectorArm(
	client: ArchiveClient,
	vector: readonly number[],
	filters: Filters,
	depth: number,
): Promise<Row[]> {
	const literal = `[${vector.join(",")}]`;
	const [at, upper, repository, factScopes, chunkScope] = boundFilters(filters);
	const [facts, near] = await Promise.all([
		client.query<Row>(VECTOR_FACT_SQL, [literal, at, upper, repository, depth, factScopes]),
		client.query<Row>(VECTOR_NEAR_SQL, [literal, depth * VECTOR_OVERFETCH]),
	]);
	const asOfMs = filters.asOf === undefined ? undefined : Date.parse(filters.asOf);
	const sinceMs = filters.chunkSince === undefined ? undefined : Date.parse(filters.chunkSince);
	const kept = near.filter(row => {
		if (row.kind !== "chunk") return false;
		const at = new Date(row.occurred_at).getTime();
		if (filters.repository !== undefined && row.repository !== filters.repository) return false;
		if (chunkScope !== null && row.scope !== chunkScope) return false;
		if (asOfMs !== undefined && at > asOfMs) return false;
		return sinceMs === undefined || at >= sinceMs;
	});
	return [...facts, ...kept.slice(0, depth)];
}

type Settled<T> = { ok: true; value: T } | { ok: false; reason: string };

async function within<T>(work: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<Settled<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<Settled<T>>(resolve => {
		timer = setTimeout(
			() => resolve({ ok: false, reason: `${label} did not answer within ${Math.round(ms / 1000)}s` }),
			ms,
		);
	});
	const aborted = new Promise<Settled<T>>(resolve => {
		signal?.addEventListener("abort", () => resolve({ ok: false, reason: `${label} aborted` }), { once: true });
	});
	try {
		return await Promise.race([
			work.then(
				(value): Settled<T> => ({ ok: true, value }),
				(error): Settled<T> => ({ ok: false, reason: messageOf(error) }),
			),
			late,
			aborted,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Sessions and memories closest to the query. With an empty query, lists the most recent sessions in the window instead of searching. Never throws for a missing key, a refused embedding or an unreachable store. */
export async function recallSessions(request: SessionRecallRequest, deps: SessionRecallDeps): Promise<SessionRecall> {
	const query = request.query.trim();
	const scope = inferMemoryScope(request.context?.cwd ?? "", request.context?.repository ?? request.repository);
	const empty = (reason: string): SessionRecall => ({
		query,
		sessions: [],
		memories: [],
		arms: { lexical: { used: false, count: 0, reason }, vector: { used: false, count: 0, reason } },
		scope,
		degraded: true,
		reason,
	});
	const now = deps.now?.() ?? new Date();
	const limit = Math.min(request.limit ?? SESSION_DEFAULT_LIMIT, SESSION_MAX_LIMIT);
	const chunkPool = Math.max(limit * 3, SESSION_ARM_DEPTH);
	const deadline = deps.deadlineMs ?? SESSION_DEADLINE_MS;
	const lexicalSince =
		request.since ??
		new Date(
			(request.asOf ? Date.parse(request.asOf) : now.getTime()) - SESSION_LEXICAL_WINDOW_DAYS * 86_400_000,
		).toISOString();
	if (query === "") return listRecentSessions(request, deps, { limit, lexicalSince, scope });
	const terms = lexicalTerms(query, request.keywords);
	const base: Filters = {
		...(request.repository === undefined ? {} : { repository: request.repository }),
		...(request.scope === undefined ? {} : { scope: request.scope }),
		...(request.asOf === undefined ? {} : { asOf: request.asOf }),
	};
	const lexical: Promise<Settled<Row[]>> =
		terms === ""
			? Promise.resolve({ ok: false, reason: "no searchable term in the query" })
			: within(
					lexicalArm(deps.client, terms, { ...base, chunkSince: lexicalSince }, chunkPool),
					deadline,
					"lexical arm",
					deps.signal,
				);
	const vector = (async (): Promise<Settled<Row[]>> => {
		if (!deps.embed)
			return { ok: false, reason: "no embedding provider in this process: the vector arm did not run" };
		const timeout = AbortSignal.timeout(EMBED_TIMEOUT_MS);
		const embedded = await within(
			deps.embed(query, deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout),
			EMBED_TIMEOUT_MS,
			"embedder",
			deps.signal,
		);
		if (!embedded.ok) return embedded;
		const queryVector = embedded.value;
		if (!queryVector || queryVector.length !== ARCHIVE_EMBEDDING_DIMENSION) {
			return { ok: false, reason: "the embedder returned no usable vector" };
		}
		return within(
			vectorArm(
				deps.client,
				queryVector,
				{ ...base, ...(request.since === undefined ? {} : { chunkSince: request.since }) },
				chunkPool,
			),
			deadline,
			"vector arm",
			deps.signal,
		);
	})();
	const [lex, vec] = await Promise.all([lexical, vector]);
	deps.signal?.throwIfAborted();
	const arms = {
		lexical: lex.ok ? { used: true, count: lex.value.length } : { used: false, count: 0, reason: lex.reason },
		vector: vec.ok ? { used: true, count: vec.value.length } : { used: false, count: 0, reason: vec.reason },
	};
	const lexicalRows = lex.ok ? lex.value : [];
	const vectorRows = vec.ok ? vec.value : [];
	if (!arms.lexical.used && !arms.vector.used) {
		return { ...empty(arms.lexical.reason ?? arms.vector.reason ?? "no arm ran"), arms, lexicalSince };
	}
	const at = request.asOf === undefined ? now.getTime() : Date.parse(request.asOf);
	let retracted: ReadonlySet<string>;
	try {
		const unique = [
			...new Map([...lexicalRows, ...vectorRows].map(row => [row.id, { id: row.id, body: row.body }])).values(),
		];
		retracted = await retractedRecordIds(deps.client, unique, at);
	} catch (error) {
		return { ...empty(`could not check whether sources are current: ${messageOf(error)}`), arms, lexicalSince };
	}
	const rows = new Map<string, Row>();
	for (const row of [...lexicalRows, ...vectorRows]) {
		if (!rows.has(row.id) && typedMemoryCurrent(row.body, at) && !isPollutedBody(row.body) && !retracted.has(row.id))
			rows.set(row.id, row);
	}
	const cleanLexical = lexicalRows.filter(row => rows.has(row.id));
	const cleanVector = vectorRows.filter(row => rows.has(row.id));
	const split = cleanLexical.some(isDistilledFact) && cleanLexical.some(row => !isDistilledFact(row));
	const fused = fuseByReciprocalRank(
		split
			? [
					cleanLexical.filter(isDistilledFact).map(r => r.id),
					cleanLexical.filter(r => !isDistilledFact(r)).map(r => r.id),
					cleanVector.map(r => r.id),
				]
			: [cleanLexical.map(r => r.id), cleanVector.map(r => r.id)],
	);
	const softRepo = (request.context?.repository ?? "").trim().toLowerCase();
	const words = [...new Set(terms.match(/[a-z0-9]+/g) ?? [])];
	interface Scored {
		row: Row;
		score: number;
		text: string;
		metadata?: MemoryHit["metadata"];
	}
	const scored: Scored[] = [];
	for (const [id, raw] of fused) {
		const row = rows.get(id);
		if (!row) continue;
		let score = isDistilledFact(row) ? raw * FACT_BOOST : raw;
		if (softRepo && row.repository?.toLowerCase() === softRepo) score *= REPO_BOOST;
		if (row.scope === scope || row.scope === "global") score *= SCOPE_BOOST;
		let typed: TypedMemory | undefined;
		try {
			typed = decodeTypedMemory(row.body);
		} catch {
			continue;
		}
		scored.push({
			row,
			score: Number(score.toFixed(6)),
			text: typed?.content ?? row.body,
			...(typed ? { metadata: typed.metadata } : {}),
		});
	}
	scored.sort((l, r) => r.score - l.score || instantOf(r.row.occurred_at).localeCompare(instantOf(l.row.occurred_at)));
	// With no cosine arm one OR'd arm cannot tell a full match from incidental hits; keep the intersection.
	let selected = scored;
	let allTermsMatch = false;
	if (cleanVector.length === 0 && words.length > 1 && scored.length > 1) {
		const full = scored.filter(hit => {
			const tokens = new Set(hit.text.toLowerCase().match(/[a-z0-9]+/g));
			return words.every(word => tokens.has(word));
		});
		if (full.length > 0) allTermsMatch = true;
		if (full.length > 0 && full.length < scored.length) selected = full;
	}
	// One arm's reciprocal-rank scores are positional, so their tail/top ratio cannot separate hits from noise;
	// rows that contain every query word are the signal there.
	if (!allTermsMatch && !hasRankingSignal(selected, limit)) {
		return { query, sessions: [], memories: [], arms, lexicalSince, scope, reason: NO_SIGNAL_REASON };
	}
	const bySession = new Map<string, Scored[]>();
	const memories: MemoryHit[] = [];
	let payload = 0;
	for (const hit of selected) {
		if (hit.row.kind === "fact") {
			if (memories.length >= 5) continue;
			const text = hit.text.length <= EVIDENCE_CHARS ? hit.text : `${hit.text.slice(0, EVIDENCE_CHARS)}…`;
			if (memories.length > 0 && payload + text.length > EVIDENCE_PAYLOAD_CHARS) continue;
			payload += text.length;
			memories.push({
				id: hit.row.id,
				score: hit.score,
				at: instantOf(hit.row.occurred_at),
				...(hit.row.repository ? { repository: hit.row.repository } : {}),
				...(hit.row.scope ? { scope: hit.row.scope } : {}),
				kind: "fact",
				...(hit.row.origin_session ? { session: hit.row.origin_session } : {}),
				text,
				...(hit.metadata ? { metadata: hit.metadata } : {}),
			});
			continue;
		}
		const list = bySession.get(hit.row.session_path) ?? [];
		list.push(hit);
		bySession.set(hit.row.session_path, list);
	}
	const sessions: SessionHit[] = [];
	for (const [path, hits] of bySession) {
		const first = hits[0]!;
		const rest = hits.slice(1, SNIPPETS_PER_SESSION).reduce((sum, hit) => sum + hit.score, 0);
		const info = describeTranscript(first.row);
		const harness = first.row.source;
		const lastMatchAt = hits
			.map(h => instantOf(h.row.occurred_at))
			.sort()
			.at(-1)!;
		sessions.push({
			...(info.id ? { id: info.id } : {}),
			harness,
			...(info.project ? { project: info.project } : {}),
			...(first.row.repository ? { repository: first.row.repository } : {}),
			path,
			...(info.startedAt ? { startedAt: info.startedAt } : {}),
			lastMatchAt,
			score: Number((first.score + 0.2 * rest).toFixed(6)),
			snippets: hits.slice(0, SNIPPETS_PER_SESSION).map(hit => ({
				at: instantOf(hit.row.occurred_at),
				text: snippetOf(hit.text, words),
			})),
			resume: resumeLine(harness, info.id, path),
		});
	}
	sessions.sort((l, r) =>
		request.asOf === undefined
			? r.score - l.score || r.lastMatchAt.localeCompare(l.lastMatchAt)
			: r.lastMatchAt.localeCompare(l.lastMatchAt) || r.score - l.score,
	);
	return {
		query,
		sessions: sessions.slice(0, limit),
		memories,
		arms,
		lexicalSince,
		scope,
		...(sessions.length === 0 && memories.length === 0 ? { reason: "no session or memory matched" } : {}),
	};
}

/** A session id, an `omp:`-style ref, or at least the first eight characters of one. */
export function parseSessionRef(value: string): { harness?: string; prefix: string } | undefined {
	const match = /^(?:([a-z]+):)?([0-9a-f]{8}(?:-[0-9a-f]{1,4}){0,3}(?:-[0-9a-f]{1,12})?)$/i.exec(value.trim());
	return match
		? { ...(match[1] ? { harness: match[1].toLowerCase() } : {}), prefix: match[2]!.toLowerCase() }
		: undefined;
}

export interface SessionLookup {
	session?: SessionHit & { chunks: number; firstPrompt?: string };
	reason?: string;
}

/**
 * One session by id or prefix. Session ids are UUIDv7, so the leading 32 bits are a timestamp: the lookup is
 * bounded to the weeks after it instead of scanning every path.
 */
export async function lookupSession(
	client: ArchiveClient,
	ref: string,
	now: Date = new Date(),
): Promise<SessionLookup> {
	const parsed = parseSessionRef(ref);
	if (!parsed) return { reason: `"${ref}" is not a session id or an id prefix of at least 8 hex characters` };
	const startMs = Number.parseInt(parsed.prefix.slice(0, 8), 16) * 65_536;
	const plausible = startMs > Date.UTC(2020, 0, 1) && startMs < now.getTime() + 86_400_000;
	const window = plausible
		? [new Date(startMs - 3_600_000).toISOString(), new Date(startMs + LOOKUP_DAYS * 86_400_000).toISOString()]
		: ["-infinity", "infinity"];
	const rows = await client.query<Row>(LOOKUP_SQL, [`%${parsed.prefix}%`, ...window]);
	const matching = rows.filter(row => !parsed.harness || row.source === parsed.harness);
	const paths = [...new Set(matching.map(row => row.session_path))];
	if (paths.length === 0) {
		return {
			reason: `no archived session id starts with ${parsed.prefix}${plausible ? ` within ${LOOKUP_DAYS} days of its timestamp` : ""}`,
		};
	}
	if (paths.length > 1) return { reason: `${parsed.prefix} is ambiguous: ${paths.join(", ")}` };
	const chunks = matching.filter(row => row.session_path === paths[0]);
	const first = chunks[0]!;
	const info = describeTranscript(first);
	const prompt = chunks.find(chunk => chunk.body.startsWith("[role: user]"))?.body.replace(/^\[role: user\]\s*/, "");
	return {
		session: {
			...(info.id ? { id: info.id } : {}),
			harness: first.source,
			...(info.project ? { project: info.project } : {}),
			...(first.repository ? { repository: first.repository } : {}),
			path: first.session_path,
			...(info.startedAt ? { startedAt: info.startedAt } : {}),
			lastMatchAt: chunks
				.map(c => instantOf(c.occurred_at))
				.sort()
				.at(-1)!,
			score: 1,
			snippets: chunks
				.slice(0, SNIPPETS_PER_SESSION)
				.map(chunk => ({ at: instantOf(chunk.occurred_at), text: snippetOf(chunk.body, []) })),
			resume: resumeLine(first.source, info.id, first.session_path),
			chunks: chunks.length,
			...(prompt ? { firstPrompt: snippetOf(prompt, [], 600) } : {}),
		},
	};
}

/** The model-facing report. */
export function formatSessionRecall(result: SessionRecall): string {
	const out: string[] = [];
	const since = result.lexicalSince?.slice(0, 10);
	const recent = result.recent === true;
	const lexical = result.arms.lexical.used ? `lexical since ${since}` : `lexical off (${result.arms.lexical.reason})`;
	const vector = result.arms.vector.used ? "semantic all time" : `semantic off (${result.arms.vector.reason})`;
	if (result.degraded) {
		out.push(
			recent
				? `recent sessions unavailable: ${result.reason}. This is not evidence of absence.`
				: `session search unavailable for "${result.query}": ${result.reason}. This is not evidence of absence.`,
		);
		return out.join("\n");
	}
	if (result.sessions.length === 0 && result.memories.length === 0) {
		if (recent) {
			out.push(`no recent sessions since ${since} (scope ${result.scope})`);
			if (result.reason) out.push(result.reason);
			out.push(`Pass \`since\` (e.g. "90d") to widen the window, or give \`query\` to search by concept.`);
			return out.join("\n");
		}
		out.push(`no sessions for "${result.query}" (${lexical}; ${vector})`);
		if (result.reason) out.push(result.reason);
		if (result.arms.lexical.used)
			out.push(
				`The lexical arm only looked back to ${since}; pass \`since\` (e.g. "90d") to widen it, or rephrase with the words the sessions used.`,
			);
		return out.join("\n");
	}
	out.push(
		recent
			? `${result.sessions.length} most recent session(s) since ${since} (scope ${result.scope}), newest first`
			: `${result.sessions.length} session(s) for "${result.query}" (${lexical}; ${vector}), best first`,
	);
	for (const [index, hit] of result.sessions.entries()) {
		const started = hit.startedAt ?? hit.lastMatchAt;
		const score = recent ? "" : `  score ${hit.score.toFixed(4)}`;
		out.push(
			"",
			`${index + 1}. ${hit.harness}:${hit.id ?? "?"}  ${started.slice(0, 16).replace("T", " ")}  ${hit.project ?? hit.repository ?? ""}${score}`,
			`   ${hit.resume}`,
		);
		for (const snippet of hit.snippets) out.push(`   ${snippet.at.slice(0, 10)}  ${snippet.text}`);
	}
	if (result.memories.length > 0) {
		out.push("", "distilled memories:");
		for (const memory of result.memories) {
			out.push(
				`  ${memory.at.slice(0, 10)}  ${memory.session ? `[${memory.session}] ` : ""}${snippetOf(memory.text, [], 600)}`,
			);
		}
	}
	if (!recent && (!result.arms.lexical.used || !result.arms.vector.used))
		out.push("", "partial: one arm did not run; sessions it would have found may be missing.");
	return out.join("\n");
}

export function formatSessionLookup(ref: string, found: SessionLookup): string {
	if (!found.session) return found.reason ?? `no session for ${ref}`;
	const s = found.session;
	return [
		`${s.harness}:${s.id ?? ref}  ${s.project ?? s.repository ?? ""}  started ${s.startedAt ?? s.lastMatchAt}  last activity ${s.lastMatchAt}  ${s.chunks} chunk(s)`,
		s.resume,
		...(s.firstPrompt ? [`first prompt: ${s.firstPrompt}`] : []),
		`path: ${s.path}`,
	].join("\n");
}
