/**
 * Past-session search behind `find({ path: "session://", query })`: the archive
 * store's transcript entries are searched across projects by matched query terms,
 * returning session ids and their `omp --resume` command.
 */
import * as path from "node:path";
import type { ArchiveClient } from "../../memory-backend/archive/client";
import { shortenPath } from "../../utils/render-utils";
import type { FindSessionHit, FindSessionsDetails } from "../details/find";
import { ToolError } from "../tool-errors";

const SESSION_SCHEME = "session://";
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 10;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const STOPWORDS = new Set([
	"a", "about", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did", "do", "does",
	"doing", "done", "find", "for", "from", "get", "got", "had", "has", "have", "he", "her", "his", "how", "i",
	"if", "in", "into", "is", "it", "its", "just", "look", "looking", "made", "make", "me", "my", "no", "not",
	"of", "on", "one", "or", "our", "please", "really", "resume", "said", "search", "session", "sessions",
	"she", "should", "single", "so", "some", "tell", "than", "that", "the", "their", "them", "then", "there",
	"these", "they", "this", "to", "today", "too", "up", "us", "use", "using", "very", "was", "we", "were",
	"what", "whats", "when", "where", "which", "who", "why", "will", "with", "work", "working", "would",
	"yesterday", "you", "your",
]);

export interface SessionSearchTarget {
	since?: number;
	until?: number;
	project?: string;
	limit?: number;
	all?: boolean;
	explicitWindow: boolean;
}

export interface SessionSearchResult {
	details: FindSessionsDetails;
	text: string;
}

interface SessionSearchRow {
	path: string;
	title: string | null;
	message_hits: number | string;
	score: number | string;
	updated_ms: number | string;
	matches: string | null;
	roles: string | null;
	header: string | null;
}

function startOfUtcDay(ms: number): number {
	const date = new Date(ms);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function parseDurationMs(value: string): number | undefined {
	const match = /^(\d+)\s*(m|min|minute|h|hour|d|day|w|week)s?$/i.exec(value.trim());
	if (!match) return undefined;
	const amount = Number(match[1]);
	const unit = match[2]!.toLowerCase();
	if (unit.startsWith("m")) return amount * 60 * 1000;
	if (unit.startsWith("h")) return amount * HOUR_MS;
	if (unit.startsWith("d")) return amount * DAY_MS;
	return amount * 7 * DAY_MS;
}

function parseBound(raw: string, now: number, side: "since" | "until"): number {
	const value = raw.trim().toLowerCase();
	if (value === "all" || value === "0") return 0;
	const start = startOfUtcDay(now);
	if (value === "today") return side === "since" ? start : start + DAY_MS;
	if (value === "yesterday") return side === "since" ? start - DAY_MS - 12 * HOUR_MS : start + 12 * HOUR_MS;
	if (value === "last week") return now - 8 * DAY_MS;
	if (value === "last month") return now - 35 * DAY_MS;
	const duration = parseDurationMs(value);
	if (duration !== undefined) return now - duration;
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (dateOnly) {
		const parsed = Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
		if (Number.isFinite(parsed)) return side === "until" ? parsed + DAY_MS : parsed;
	}
	const parsed = Date.parse(raw);
	if (Number.isFinite(parsed)) return parsed;
	throw new ToolError(`Invalid session ${side} value: ${JSON.stringify(raw)} (use e.g. 2d, yesterday, 2026-12-19)`);
}

/**
 * Parses a `session://` root as a past-session search, or returns `undefined`
 * when `rawPath` names one session (`session://<id>`), which the URL filesystem reads.
 */
export function parseSessionSearchTarget(rawPath: string | undefined, now = Date.now()): SessionSearchTarget | undefined {
	const raw = rawPath?.trim() ?? "";
	if (!raw.startsWith(SESSION_SCHEME)) return undefined;
	const rest = raw.slice(SESSION_SCHEME.length);
	const queryStart = rest.indexOf("?");
	const base = queryStart < 0 ? rest : rest.slice(0, queryStart);
	if (base.replace(/^\/+/, "").length > 0) return undefined;
	const params = new URLSearchParams(queryStart < 0 ? "" : rest.slice(queryStart + 1));
	const target: SessionSearchTarget = { explicitWindow: false };
	if (params.has("all") && !["0", "false", "no"].includes(params.get("all")!.toLowerCase())) {
		target.all = true;
		target.since = 0;
		target.explicitWindow = true;
	}
	const since = params.get("since");
	if (since !== null && since.trim().length > 0) {
		target.since = parseBound(since, now, "since");
		target.explicitWindow = true;
	}
	const until = params.get("until");
	if (until !== null && until.trim().length > 0) {
		target.until = parseBound(until, now, "until");
		target.explicitWindow = true;
	}
	if (target.until === undefined && target.explicitWindow) target.until = now + HOUR_MS;
	const project = params.get("project");
	if (project !== null && project.trim().length > 0) target.project = project.trim();
	const rawLimit = params.get("limit");
	if (rawLimit !== null) {
		const limit = Number(rawLimit);
		if (!Number.isInteger(limit) || limit < 1) throw new ToolError(`Invalid session limit: ${JSON.stringify(rawLimit)}`);
		target.limit = Math.min(limit, MAX_LIMIT);
	}
	return target;
}

/** A relative time phrase in the query narrows the way `?since` and `?until` do. */
function queryWindow(query: string, now: number): { since: number; until: number } | undefined {
	const lower = query.toLowerCase();
	const start = startOfUtcDay(now);
	if (/\byesterday\b/.test(lower)) return { since: start - 36 * HOUR_MS, until: start + 12 * HOUR_MS };
	if (/\btoday\b/.test(lower)) return { since: start - 12 * HOUR_MS, until: now + 12 * HOUR_MS };
	if (/\blast week\b/.test(lower)) return { since: now - 8 * DAY_MS, until: now + HOUR_MS };
	if (/\blast month\b/.test(lower)) return { since: now - 35 * DAY_MS, until: now + HOUR_MS };
	if (/\bthis week\b/.test(lower)) return { since: start - 12 * HOUR_MS, until: now + HOUR_MS };
	const ago = /\b(\d+)\s+days?\s+ago\b/.exec(lower);
	if (ago) {
		const days = Number(ago[1]);
		return { since: start - (days + 1) * DAY_MS - 12 * HOUR_MS, until: start - (days - 1) * DAY_MS + 12 * HOUR_MS };
	}
	return undefined;
}

function queryTerms(query: string, extraKeywords: readonly string[]): { keywords: string[]; patterns: string[] } {
	const terms = [...query.split(/[^\p{L}\p{N}_]+/u), ...extraKeywords]
		.map(term => term.trim().toLowerCase())
		.filter(Boolean);
	const keywords = new Set<string>();
	for (const term of terms) {
		if (term.length < 3 || STOPWORDS.has(term) || /^\d+$/.test(term)) continue;
		keywords.add(term);
	}
	const list = [...keywords].slice(0, 8);
	const patterns = list.map(keyword => {
		let stem = keyword;
		if (stem.length > 5) stem = stem.replace(/(ing|ed|es|s)$/, "");
		if (stem.length > 4 && stem.endsWith("y")) stem = stem.slice(0, -1);
		stem = stem.replace(/([bcdfghjklmnpqrstvwxz])\1$/, "$1");
		if (stem.length < 3) stem = keyword;
		return `%${stem}%`;
	});
	return { keywords: list, patterns: [...new Set(patterns)] };
}

function sessionId(filePath: string): string {
	const base = path.basename(filePath);
	const match = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(base);
	return match?.[1] ?? base.replace(/\.jsonl$/i, "");
}

function parseHeader(header: string | null | undefined): { cwd?: string; title?: string } {
	if (!header) return {};
	const cwdMatch = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(header);
	let cwd: string | undefined;
	if (cwdMatch?.[1] !== undefined) {
		try {
			cwd = JSON.parse(`"${cwdMatch[1]}"`) as string;
		} catch {
			cwd = cwdMatch[1];
		}
	}
	const titleMatch = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(header);
	let title: string | undefined;
	if (titleMatch?.[1] !== undefined) {
		try {
			title = JSON.parse(`"${titleMatch[1]}"`) as string;
		} catch {
			title = titleMatch[1];
		}
	}
	return { cwd, title };
}

function sessionSearchSQL(termCount: number, hasProject: boolean): string {
	const termClauses = Array.from({ length: termCount }, (_, index) => `e.text ILIKE $${index + 1}`);
	const hitClauses = termClauses.map(clause => `(CASE WHEN ${clause} THEN 1 ELSE 0 END)`).join(" + ");
	let param = termCount + 1;
	const sinceParam = `$${param++}`;
	const untilParam = `$${param++}`;
	const projectParam = hasProject ? `$${param++}` : undefined;
	const limitParam = `$${param++}`;
	return `WITH matched AS (
	SELECT e.path, e.at_ms, e.role, left(e.text, 400) AS text,
		(${hitClauses})::int AS term_hits
	FROM omp_archive_entries e
	WHERE e.kind = 'message' AND e.role IN ('user', 'assistant')
		AND e.at_ms >= ${sinceParam} AND e.at_ms < ${untilParam}
		${hasProject ? `AND e.path LIKE ${projectParam}` : ""}
		AND (${termClauses.join(" OR ")})
),
ranked AS (
	SELECT path, count(*)::int AS message_hits, sum(term_hits)::int AS score,
		max(at_ms) AS updated_ms,
		jsonb_agg(left(regexp_replace(text, '[[:space:]]+', ' ', 'g'), 320) ORDER BY term_hits DESC, at_ms DESC)::text AS matches,
		jsonb_agg(role ORDER BY term_hits DESC, at_ms DESC)::text AS roles
	FROM matched
	GROUP BY path
)
SELECT r.path, r.message_hits, r.score, r.updated_ms, r.matches, r.roles, f.title,
	left(regexp_replace(f.content, '[[:space:]]+', ' ', 'g'), 4096) AS header
FROM ranked r
LEFT JOIN omp_session_files f ON f.path = r.path
ORDER BY r.score DESC, r.message_hits DESC, r.updated_ms DESC
LIMIT ${limitParam}`;
}

function likePattern(value: string): string {
	return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

function textArray(value: string | null): string[] {
	if (!value) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.map(entry => String(entry)) : [];
	} catch {
		return [];
	}
}

/**
 * Searches archived session transcripts for every query term, across projects,
 * within the target's time window. `client` defaults to the archive store backed
 * by `SESSIONS_DB_URL`.
 */
export async function searchPastSessions(options: {
	query: string;
	grepKeywords?: readonly string[];
	target: SessionSearchTarget;
	client: ArchiveClient;
	limit?: number;
	cwd: string;
	now?: number;
}): Promise<SessionSearchResult> {
	const now = options.now ?? Date.now();
	const query = options.query.trim();
	const { keywords, patterns } = queryTerms(query, options.grepKeywords ?? []);
	if (patterns.length === 0) {
		throw new ToolError(`No searchable terms in session query: ${JSON.stringify(query)}`);
	}
	if (!options.client.url) {
		throw new ToolError("Past session search needs SESSIONS_DB_URL (the archive session store)");
	}
	const relative = options.target.explicitWindow ? undefined : queryWindow(query, now);
	const since = options.target.since ?? relative?.since ?? now - DEFAULT_WINDOW_MS;
	const until = options.target.until ?? relative?.until ?? now + HOUR_MS;
	const limit = options.limit ?? options.target.limit ?? DEFAULT_LIMIT;
	const projectPattern = options.target.project ? likePattern(options.target.project) : undefined;
	const sql = sessionSearchSQL(patterns.length, projectPattern !== undefined);
	const values: unknown[] = [...patterns, since, until];
	if (projectPattern !== undefined) values.push(projectPattern);
	values.push(limit);

	const started = performance.now();
	let rows: SessionSearchRow[];
	try {
		rows = await options.client.query<SessionSearchRow>(sql, values);
	} catch (error) {
		throw new ToolError(`Past session search failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const sessions: FindSessionHit[] = [];
	for (const row of rows) {
		const id = sessionId(row.path);
		const header = parseHeader(row.header);
		const rawMatches = textArray(row.matches);
		const rawRoles = textArray(row.roles);
		const matches: FindSessionHit["matches"] = [];
		const seen = new Set<string>();
		for (let index = 0; index < rawMatches.length && matches.length < 3; index++) {
			const text = rawMatches[index]!.trim();
			if (!text || seen.has(text)) continue;
			seen.add(text);
			matches.push({
				source: rawRoles[index] === "assistant" ? "assistant" : "user",
				text,
			});
		}
		sessions.push({
			id,
			title: row.title?.trim() || header.title || "(untitled session)",
			project: header.cwd ? shortenPath(header.cwd) : null,
			updated: new Date(Number(row.updated_ms)).toISOString(),
			score: Number(row.score),
			matches,
			resume: `omp --resume ${id}`,
		});
	}
	const defaulted =
		!options.target.explicitWindow && !relative && options.target.since === undefined && options.target.until === undefined;
	const notice = defaulted
		? `Searched the last ${Math.round(DEFAULT_WINDOW_MS / DAY_MS)} days; use path: "session://?since=..." or "session://?all=1" for older sessions.`
		: undefined;
	const sinceLabel = new Date(since).toISOString();
	const untilLabel = new Date(until).toISOString();
	const windowLabel = ` (${sinceLabel} – ${untilLabel})`;
	const lines: string[] = [];
	if (sessions.length === 0) {
		lines.push(`No past sessions matching "${query}"${windowLabel}.`);
	} else {
		lines.push(`${sessions.length} past session(s) matching "${query}"${windowLabel}, strongest first:`);
		for (const hit of sessions) {
			const project = hit.project ? ` · ${hit.project}` : "";
			lines.push(`- ${hit.updated} · ${hit.title}${project}`);
			lines.push(`  session: ${hit.id}`);
			for (const match of hit.matches) lines.push(`  ${match.source}: ${match.text}`);
			lines.push(`  resume: ${hit.resume}`);
		}
	}
	if (notice) lines.push("", notice);
	const details: FindSessionsDetails = {
		mode: "sessions",
		query,
		keywords,
		sessions,
		since: sinceLabel,
		until: untilLabel,
		notice,
		elapsedMs: performance.now() - started,
		cwd: options.cwd,
	};
	return { details, text: lines.join("\n") };
}
