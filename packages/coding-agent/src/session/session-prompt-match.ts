import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import {
	findSessionContinuation,
	isForeignSession,
	readSessionInfo,
	type ResumeTarget,
	skillInvocationLine,
} from "./session-listing";
import { computeDefaultSessionDirAsync } from "./session-paths";
import type { SessionStorage, SessionUserLine } from "./session-storage";
import { resolveSessionStorage } from "./session-storage-env";

/** Sessions asked about in one query (small at first: the newest usually hold the hit), and queries in flight. */
const FIRST_BATCH = 15;
const MAX_BATCH = 120;
const WAVE = 4;

enum PromptMatchKind {
	Contains = 1,
	StartsWith = 2,
}

function normalize(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * A `LIKE` pattern (escape `!`) a stored JSONL line carrying `query` must match: the words as JSON spells them,
 * in order, with anything between, so a prompt's line breaks still fit the spaces typed at the shell.
 */
function storedLinePattern(query: string): string {
	// A `/skill:` prompt is stored as the skill's name and arguments, without the prefix.
	const words = query
		.trim()
		.replace(/^\/skill:/i, "")
		.split(/\s+/);
	return `%${words.map(word => JSON.stringify(word).slice(1, -1).replace(/[!%_]/g, "!$&")).join("%")}%`;
}

/** The text the user typed to make the stored message `line`, if it is one. */
function typedText(line: string): string | undefined {
	if (!line.includes('"role":"user"')) return skillInvocationLine(line);
	let entry: {
		type?: string;
		message?: { role?: string; content?: unknown; synthetic?: boolean; attribution?: string };
	};
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	const message = entry.message;
	if (entry.type !== "message" || message?.role !== "user") return undefined;
	if (message.synthetic || message.attribution === "agent") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(part => (part?.type === "text" ? part.text : "")).join(" ") : undefined;
}

/** How `line` fits `query`, when it is a prompt the user typed that carries it. */
function matchLine(line: string, query: string): PromptMatchKind | undefined {
	const typed = typedText(line);
	if (typed === undefined) return undefined;
	const text = normalize(typed);
	if (text.startsWith(query)) return PromptMatchKind.StartsWith;
	return text.includes(query) ? PromptMatchKind.Contains : undefined;
}

async function userLines(
	paths: readonly string[],
	pattern: string,
	storage: SessionStorage,
): Promise<readonly SessionUserLine[]> {
	const found = await storage.findUserLines?.(paths, pattern);
	if (found) return found;
	const lines: SessionUserLine[] = [];
	for (const path of paths) {
		try {
			for (const line of (await storage.readText(path)).split("\n")) lines.push({ path, line });
		} catch {
			// Vanished since it was listed.
		}
	}
	return lines;
}

/**
 * The newest session among `files` with a prompt that carries `query`. Searches newest first and stops at the
 * first group that has a hit; within it, a prompt starting with the text beats one that only contains it.
 */
async function searchFiles(
	files: readonly string[],
	query: string,
	pattern: string,
	storage: SessionStorage,
	onProgress?: (searched: number, total: number) => void,
): Promise<(ResumeTarget & { matchedTitle?: string }) | undefined> {
	const mtimes = new Map<string, number>();
	for (const file of files) {
		try {
			mtimes.set(file, storage.statSync(file).mtimeMs);
		} catch {
			// Vanished since it was listed.
		}
	}
	const newest = [...mtimes.keys()].sort((a, b) => mtimes.get(b)! - mtimes.get(a)!);
	for (let start = 0, size = FIRST_BATCH; start < newest.length; size = Math.min(size * 2, MAX_BATCH)) {
		onProgress?.(start, newest.length);
		const batches: string[][] = [];
		for (let i = 0; i < WAVE && start < newest.length; i++, start += size) {
			batches.push(newest.slice(start, start + size));
		}
		const kinds = new Map<string, PromptMatchKind>();
		for (const lines of await Promise.all(batches.map(batch => userLines(batch, pattern, storage)))) {
			for (const { path, line } of lines) {
				const kind = matchLine(line, query);
				if (kind !== undefined && kind > (kinds.get(path) ?? 0)) kinds.set(path, kind);
			}
		}
		const hits = [...kinds].sort(([a, x], [b, y]) => y - x || mtimes.get(b)! - mtimes.get(a)!);
		for (const [path] of hits) {
			const session = await readSessionInfo(path, storage);
			if (!session || isForeignSession(session)) continue;
			const continuation = await findSessionContinuation(path, storage);
			return { session: continuation?.session ?? session, continuation, matchedTitle: session.title };
		}
	}
	return undefined;
}

/**
 * The session a `--resume` text names by what the user typed in it: a prompt that starts with or contains the
 * text. Looks in `sessionDir` (else `cwd`'s default directory) first, then, without `sessionDir`, everywhere.
 */
export async function resolveResumeTargetByPrompt(
	query: string,
	cwd: string,
	sessionDir?: string,
	onProgress?: (searched: number, total: number) => void,
): Promise<(ResumeTarget & { matchedTitle?: string }) | undefined> {
	const wanted = normalize(query);
	if (!wanted) return undefined;
	const pattern = storedLinePattern(query);
	const storage = await resolveSessionStorage();
	const localDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	await storage.ensureIndexed?.({ dir: localDir });
	const local = storage.listFilesSync(localDir, "*.jsonl");
	const found = await searchFiles(local, wanted, pattern, storage, onProgress);
	if (found || sessionDir) return found;
	await storage.ensureIndexed?.("all");
	const searched = new Set(local);
	const others = storage.listFilesSync(getSessionsDir(), "*/*.jsonl").filter(file => !searched.has(file));
	return searchFiles(others, wanted, pattern, storage, onProgress);
}
