import * as path from "node:path";
import { normalizePathForComparison } from "@oh-my-pi/pi-utils/dirs";
import {
	findSessionContinuation,
	listAllSessions,
	listSessions,
	isForeignSession,
	listIndexedTitles,
	readSessionInfo,
	type ResumeTarget,
	type SessionInfo,
} from "./session-listing";
import { computeDefaultSessionDirAsync } from "./session-paths";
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
 * The session a `--resume` key opens when it is not an id: the best title match
 * ({@link rankSessionsByTitle}) among `sessionDir`'s sessions, or among every
 * project's sessions when no directory was given, followed to the copy of its
 * conversation to resume. `undefined` when no title fits.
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
			const info = await readSessionInfo(session.path, storage);
			if (info && !isForeignSession(info)) {
				best = info;
				break;
			}
		}
	} else {
		const sessions = sessionDir ? await listSessions(sessionDir, storage) : await listAllSessions(storage);
		best = rankSessionsByTitle(query, sessions, cwd)[0]?.session;
	}
	if (!best) return undefined;
	const continuation = await findSessionContinuation(best.path, storage);
	return { session: continuation?.session ?? best, continuation, matchedTitle: best.title?.trim() ?? query };
}
