import * as path from "node:path";
import { getSessionsDir, normalizePathForComparison } from "@oh-my-pi/pi-utils/dirs";
import {
	findSessionContinuation,
	listAllSessions,
	listSessions,
	isForeignSession,
	listIndexedTitles,
	readResumeSession,
	type ResumeTarget,
	type SessionInfo,
} from "./session-listing";
import { computeDefaultSessionDirAsync } from "./session-paths";
import type { SessionStorage } from "./session-storage";
import { resolveSessionStorage } from "./session-storage-env";

/** How a query fits a title; a higher kind always outranks a lower one. */
enum TitleMatchKind {
	AllWords = 1,
	Substring = 2,
	Prefix = 3,
	Exact = 4,
}

/** What ranking reads of a session. */
type Titled = Pick<SessionInfo, "title" | "cwd" | "modified">;

export interface SessionTitleMatch<T extends Titled = SessionInfo> {
	session: T;
	kind: TitleMatchKind;
	/** The session was started in the launch directory. */
	sameDirectory: boolean;
	/** Share of the title the query spells out, 0..1. */
	coverage: number;
}

function normalizeTitle(value: string | undefined): string {
	const firstLine = value?.split(/\r?\n/, 1)[0] ?? "";
	// Generated titles lead with an icon glyph; it is decoration, not the start of the name.
	return firstLine
		.replace(/^[\p{Co}\p{So}\p{Emoji_Modifier}\uFE0F\u200D\s]+/u, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function matchKind(title: string, query: string, words: readonly string[]): TitleMatchKind | undefined {
	if (title === query) return TitleMatchKind.Exact;
	if (title.startsWith(query)) return TitleMatchKind.Prefix;
	if (title.includes(query)) return TitleMatchKind.Substring;
	if (words.length > 1 && words.every(word => title.includes(word))) return TitleMatchKind.AllWords;
	return undefined;
}

function compareMatches(a: SessionTitleMatch<Titled>, b: SessionTitleMatch<Titled>): number {
	return (
		b.kind - a.kind ||
		Number(b.sameDirectory) - Number(a.sameDirectory) ||
		b.session.modified.getTime() - a.session.modified.getTime() ||
		b.coverage - a.coverage
	);
}

/**
 * Sessions whose title fits `query`, best first.
 *
 * A title matches when it equals the query, starts with it, contains it, or
 * contains every word of it (case and whitespace ignored). A closer kind of
 * match always wins. Within a kind, a session started in `cwd` leads, then
 * the most recently modified, then the title the query covers most. Sessions
 * without a title never match: a first prompt is not a name.
 */
export function rankSessionsByTitle<T extends Titled>(
	query: string,
	sessions: readonly T[],
	cwd: string,
): SessionTitleMatch<T>[] {
	const normalizedQuery = normalizeTitle(query);
	if (!normalizedQuery) return [];
	const words = normalizedQuery.split(" ");
	const launchDirectory = normalizePathForComparison(cwd);
	const matches: SessionTitleMatch<T>[] = [];
	for (const session of sessions) {
		const title = normalizeTitle(session.title);
		if (!title) continue;
		const kind = matchKind(title, normalizedQuery, words);
		if (kind === undefined) continue;
		matches.push({
			session,
			kind,
			sameDirectory: session.cwd !== "" && normalizePathForComparison(session.cwd) === launchDirectory,
			coverage: normalizedQuery.length / title.length,
		});
	}
	return matches.sort(compareMatches);
}

/**
 * A `LIKE` pattern
 * the words as JSON spells them, in order, with anything between.
 */
function titleLinePattern(query: string): string {
	const words = query.trim().split(/\s+/);
	return `%"title":"%${words.map(word => JSON.stringify(word).slice(1, -1).replace(/[!%_]/g, "!$&")).join("%")}%`;
}

/**
 * The newest session that was once named like `query`: the whole former title, or its start. Looser fits are
 * left to the prompt search, since a name a session gave up says less than one it has.
 */
async function findByFormerTitle(
	query: string,
	cwd: string,
	sessionDir: string | undefined,
	storage: SessionStorage,
): Promise<{ session: SessionInfo; formerTitle: string } | undefined> {
	if (!normalizeTitle(query)) return undefined;
	const lines = await storage.findTitleLines?.(titleLinePattern(query));
	if (!lines?.length) return undefined;
	await storage.ensureIndexed?.(sessionDir ? { dir: sessionDir } : "all");
	const listed = new Set(storage.listFilesSync(sessionDir ?? getSessionsDir(), sessionDir ? "*.jsonl" : "*/*.jsonl"));
	const localDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	const former: { path: string; title: string; cwd: string; modified: Date }[] = [];
	for (const { path: file, line } of lines) {
		if (!listed.has(file)) continue;
		let entry: { title?: unknown; previousTitle?: unknown };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const modified = storage.statSync(file).mtime;
		const cwdOf = path.dirname(file) === localDir ? cwd : "";
		// The name a session was born with is only recorded as the first rename's `previousTitle`.
		for (const title of [entry.title, entry.previousTitle]) {
			if (typeof title === "string") former.push({ path: file, title, cwd: cwdOf, modified });
		}
	}
	for (const { session, kind } of rankSessionsByTitle(query, former, cwd)) {
		if (kind < TitleMatchKind.Prefix) break;
		const info = await readResumeSession(session.path, storage);
		if (info && !isForeignSession(info)) return { session: info, formerTitle: session.title };
	}
	return undefined;
}

/**
 * The session a `--resume` key opens when it is not an id: the best title match
 * ({@link rankSessionsByTitle}) among `sessionDir`'s sessions, or among every
 * project's sessions when no directory was given, followed to the copy of its
 * conversation to resume. When no current title fits, the newest session once named so. `undefined` otherwise.
 */
export async function resolveResumeTargetByTitle(
	query: string,
	cwd: string,
	sessionDir?: string,
): Promise<(ResumeTarget & { matchedTitle: string }) | undefined> {
	const storage = await resolveSessionStorage();
	const indexed = await listIndexedTitles(sessionDir, storage);
	let best: SessionInfo | undefined;
	if (indexed) {
		// The index records no working directory, but the bucket a session sits in names it.
		const localDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
		const candidates = indexed.map(entry => ({ ...entry, cwd: path.dirname(entry.path) === localDir ? cwd : "" }));
		// Each scan is a round trip on a shared store: rank from the index, then read only until one opens.
		for (const { session } of rankSessionsByTitle(query, candidates, cwd)) {
			const info = await readResumeSession(session.path, storage);
			if (info && !isForeignSession(info)) {
				best = info;
				break;
			}
		}
	} else {
		const sessions = sessionDir ? await listSessions(sessionDir, storage) : await listAllSessions(storage);
		best = rankSessionsByTitle(query, sessions, cwd)[0]?.session;
	}
	let formerTitle: string | undefined;
	if (!best) {
		const former = await findByFormerTitle(query, cwd, sessionDir, storage);
		if (!former) return undefined;
		best = former.session;
		formerTitle = former.formerTitle;
	}
	const continuation = await findSessionContinuation(best.path, storage);
	const matchedTitle = formerTitle ?? best.title?.trim() ?? query;
	return { session: continuation?.session ?? best, continuation, matchedTitle };
}
