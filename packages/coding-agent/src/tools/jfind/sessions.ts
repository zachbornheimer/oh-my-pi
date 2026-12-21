/** Past-session lookup in Neon, ranked by distinct ideas in user-authored prompts. */
import { SQL } from "bun";
import { resumeCommand } from "../../utils/resume-command";
import { ToolError } from "../tool-errors";

const SESSION_ID = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const STOPWORDS = new Set(
	"a about an and at command for from had have i into last look looking of one resume session sessions single that the this to today was week were what whats with work yesterday".split(
		" ",
	),
);
/** Keep literal spellings alongside common paraphrases. */
const EXPANSIONS: Record<string, readonly string[]> = {
	unifying: ["consolidat", "unify", "one agent", "single session"],
	unify: ["consolidat", "one agent"],
	consolidating: ["consolidat", "one agent"],
	consolidate: ["consolidat", "one agent"],
	tooling: ["harness"],
	tools: ["tooling", "harness"],
	controlling: ["control", "supervis", "delegat", "subagent"],
	control: ["supervis", "delegat", "subagent"],
};
const DAY_MS = 86400000;
const MATCH_LIMIT = 2000;
const MESSAGES_PER_SESSION = 64;
const EXCERPT_CHARS = 180;
const HITS_SHOWN = 5;

export interface SessionGroup {
	term: string;
	needles: readonly string[];
}
export interface SessionMessage {
	id: string;
	atMs: number;
	text: string;
}
export interface SessionSearchHit {
	id: string;
	resume: string;
	at: string;
	excerpt: string;
	matched: number;
	groups: number;
}
export interface SessionWindow {
	sinceMs: number;
	untilMs: number;
	label: string;
}
export interface SessionSearchResult {
	window: SessionWindow;
	hits: SessionSearchHit[];
	note?: string;
}

export function isSessionScope(path: string | undefined): boolean {
	return typeof path === "string" && path.trim().toLowerCase().startsWith("session://");
}

export function sessionGroups(query: string, extra: readonly string[] = []): SessionGroup[] {
	const terms = new Set<string>();
	for (const input of [query, ...extra]) {
		for (const term of input
			.toLowerCase()
			.replace(/['’]/g, "")
			.split(/[^a-z0-9]+/)) {
			if (term.length >= 2 && !STOPWORDS.has(term)) terms.add(term);
		}
	}
	return [...terms].map(term => ({ term, needles: [...new Set([term, ...(EXPANSIONS[term] ?? [])])] }));
}

function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayWindow(start: Date, label: string): SessionWindow {
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return { sinceMs: start.getTime(), untilMs: end.getTime(), label: `${label} (${localDay(start)}, ${zone})` };
}

function parseBound(value: string, now: Date): SessionWindow | undefined {
	const text = value.trim().toLowerCase();
	if (text === "yesterday" || text === "today") {
		const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		if (text === "yesterday") start.setDate(start.getDate() - 1);
		return dayWindow(start, text);
	}
	const days = text === "last week" ? 7 : /^(\d+)d$/.exec(text)?.[1];
	if (days !== undefined && Number(days) > 0) {
		return {
			sinceMs: now.getTime() - Number(days) * DAY_MS,
			untilMs: now.getTime() + 1,
			label: `the last ${days} days`,
		};
	}
	if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
		const date = new Date(`${text}T00:00:00`);
		if (Number.isFinite(date.getTime()) && localDay(date) === text) return dayWindow(date, text);
	}
	return undefined;
}

/** Calendar days use the host timezone; explicit `until` is exclusive. */
export function sessionWindow(path: string, query: string, now = new Date()): SessionWindow {
	const params = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
	const since = params.get("since");
	const until = params.get("until");
	if (since !== null || until !== null) {
		const parsed = parseBound(since ?? "14d", now);
		if (!parsed) throw new ToolError("Invalid session `since`: use yesterday, today, last week, Nd or YYYY-MM-DD.");
		// A date after `since` is a lower bound, whereas yesterday/today select a calendar day.
		if (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) parsed.untilMs = now.getTime() + 1;
		if (until !== null) {
			const end = /^\d{4}-\d{2}-\d{2}$/.test(until) ? parseBound(until, now)?.sinceMs : undefined;
			if (end === undefined || end <= parsed.sinceMs)
				throw new ToolError("Session `until` must be a YYYY-MM-DD date after `since` (the end date is exclusive).");
			return { ...parsed, untilMs: end, label: `${parsed.label} before ${until}` };
		}
		if (parsed.untilMs <= parsed.sinceMs) throw new ToolError("Session `since` must precede the current time.");
		return parsed;
	}
	const namedDay = /\b(yesterday|today|last week)\b/i.exec(query)?.[1];
	const dated = /\b\d{4}-\d{2}-\d{2}\b/.exec(query)?.[0];
	const bound = namedDay ?? dated ?? "14d";
	const parsed = parseBound(bound, now);
	if (!parsed) throw new ToolError(`Invalid session date: ${bound}`);
	return parsed;
}

export function sessionIdFromPath(path: string): string | undefined {
	return SESSION_ID.exec(path)?.[1]?.toLowerCase();
}

function isPasted(text: string): boolean {
	return (
		text.trimStart().startsWith("<file ") ||
		text.includes("Execution Forensics Analyst") ||
		text.includes("Rewrite Linear ticket")
	);
}

/** Repetition cannot raise a score; pasted instructions cannot outrank authored prompts. */
export function rankSessionMessages(
	messages: readonly SessionMessage[],
	groups: readonly SessionGroup[],
	excludeId?: string,
): SessionSearchHit[] {
	const byId = new Map<string, SessionMessage[]>();
	for (const message of messages) {
		if (!message.id || message.id === excludeId) continue;
		const corpus = byId.get(message.id);
		if (corpus) corpus.push(message);
		else byId.set(message.id, [message]);
	}
	const hits: SessionSearchHit[] = [];
	for (const [id, all] of byId) {
		const authored = all.filter(message => !isPasted(message.text));
		const corpus = authored.length ? authored : all;
		const matched = new Set<number>();
		let best = corpus[0]!;
		let bestScore = -1;
		let excerptStart = 0;
		for (const message of corpus) {
			const folded = message.text.toLowerCase();
			let score = 0;
			let first = folded.length;
			for (let index = 0; index < groups.length; index++) {
				let position = -1;
				for (const needle of groups[index]!.needles) {
					const found = folded.indexOf(needle);
					if (found >= 0 && (position < 0 || found < position)) position = found;
				}
				if (position >= 0) {
					matched.add(index);
					score++;
					first = Math.min(first, position);
				}
			}
			if (score > bestScore || (score === bestScore && message.atMs > best.atMs)) {
				best = message;
				bestScore = score;
				excerptStart = Math.max(0, first - 50);
			}
		}
		if (!matched.size) continue;
		const excerpt = best.text.slice(excerptStart).replace(/\s+/g, " ").trim();
		hits.push({
			id,
			resume: resumeCommand(id),
			at: new Date(best.atMs).toISOString().slice(0, 16) + "Z",
			excerpt: `${excerptStart ? "…" : ""}${excerpt.slice(0, EXCERPT_CHARS)}${excerpt.length > EXCERPT_CHARS ? "…" : ""}`,
			matched: matched.size,
			groups: groups.length,
		});
	}
	return hits.sort((a, b) => b.matched - a.matched || b.at.localeCompare(a.at));
}

export function formatSessionSearch(query: string, result: SessionSearchResult): string {
	const subject = JSON.stringify(query);
	if (!result.hits.length)
		return `No past session matched ${subject} ${result.window.label}.${result.note ? ` ${result.note}` : ""} Adjust the date window or pass fewer, more distinctive words in query.`;
	const lines = [`Sessions matching ${subject} ${result.window.label}, best first:`];
	if (result.note) lines.push(result.note);
	for (const hit of result.hits.slice(0, HITS_SHOWN)) {
		lines.push(`- ${hit.resume} · ${hit.at} · ${hit.matched}/${hit.groups} ideas`, `  ${hit.excerpt}`);
	}
	lines.push("Resume with the `omp --resume <id>` command.");
	return lines.join("\n");
}

interface ArchiveRow {
	path: string;
	at_ms: number | string;
	text: string;
	total_matches: number | string;
}

/** Filter all ideas, not just the longest word. Bound each session before the global cap. */
async function queryRows(
	sql: SQL,
	window: SessionWindow,
	groups: readonly SessionGroup[],
	excludeId?: string,
): Promise<ArchiveRow[]> {
	await sql`SELECT set_config('statement_timeout', '15000', false)`;
	const patterns = [...new Set(groups.flatMap(group => group.needles))].map(needle => `%${needle}%`);
	const excludedPath = excludeId ? `%_${excludeId}.jsonl` : "";
	return await sql<ArchiveRow[]>`
		WITH matches AS (
			SELECT path, at_ms, text,
				row_number() OVER (PARTITION BY path ORDER BY at_ms DESC) AS position,
				count(*) OVER (PARTITION BY path) AS total_matches
			FROM public.omp_archive_entries
			WHERE role = 'user'
				AND at_ms >= ${window.sinceMs} AND at_ms < ${window.untilMs}
				AND path ~* ${SESSION_ID.source}
				AND path NOT LIKE ${excludedPath}
				AND text ILIKE ANY(${patterns})
				AND text NOT LIKE '<file %'
				AND text NOT ILIKE '%Execution Forensics Analyst%'
				AND text NOT ILIKE '%Rewrite Linear ticket%'
		)
		SELECT path, at_ms, text, total_matches FROM matches
		WHERE position <= ${MESSAGES_PER_SESSION}
		ORDER BY at_ms DESC LIMIT ${MATCH_LIMIT}
	`;
}

export async function searchPastSessions(options: {
	path: string;
	query: string;
	extraTerms?: readonly string[];
	excludeId?: string;
	databaseUrl?: string;
	now?: Date;
	signal?: AbortSignal;
}): Promise<SessionSearchResult> {
	options.signal?.throwIfAborted();
	const window = sessionWindow(options.path, options.query, options.now);
	const groups = sessionGroups(options.query, options.extraTerms);
	if (!groups.length) return { window, hits: [], note: "The query had no distinctive words." };
	const databaseUrl = options.databaseUrl ?? process.env.SESSIONS_DB_URL;
	if (!databaseUrl) throw new ToolError("SESSIONS_DB_URL is not set. Session transcripts are only in that database.");
	const sql = new SQL(databaseUrl, { max: 1 });
	const abort = () => {
		void sql.close({ timeout: 0 }).catch(() => {});
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	try {
		const rows = await queryRows(sql, window, groups, options.excludeId);
		options.signal?.throwIfAborted();
		const messages: SessionMessage[] = [];
		for (const row of rows) {
			const id = sessionIdFromPath(row.path);
			if (id) messages.push({ id, atMs: Number(row.at_ms), text: row.text });
		}
		const hits = rankSessionMessages(messages, groups, options.excludeId);
		const partial = rows.length === MATCH_LIMIT || rows.some(row => Number(row.total_matches) > MESSAGES_PER_SESSION);
		return {
			window,
			hits,
			...(partial
				? {
						note: `Partial search: ranked at most ${MATCH_LIMIT} prompts and ${MESSAGES_PER_SESSION} matching prompts per session. Narrow the date window or use more distinctive terms.`,
					}
				: {}),
		};
	} catch (error) {
		// Aborting closes the connection, so the query fails with a driver error: report the caller's reason instead.
		options.signal?.throwIfAborted();
		throw error;
	} finally {
		options.signal?.removeEventListener("abort", abort);
		await sql.close();
	}
}
