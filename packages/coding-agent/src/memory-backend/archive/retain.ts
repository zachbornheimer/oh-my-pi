/**
 * Retention for the `archive` backend: a session's own turns written back into
 * `public.memory_chunks`, so a later session recalls them.
 *
 * Shape mirrors `mnemopi/state.ts`: a per-session state subscribes to the session, reacts to
 * `agent_end`, counts user turns and writes once `retainEveryNTurns` of them are unretained.
 * `backfill.ts` reuses the chunking, cursor and write helpers below for transcripts that are already
 * on disk, so live retention and backfill agree on ids and on what counts as already stored.
 *
 * Hard rules this file keeps:
 *  - No model call on the write path: text is chunked, optionally embedded, and inserted.
 *  - Soft context: `repository` and `scope` are stored on every row and never used to exclude one.
 *  - Idempotent: a chunk's id is derived from the transcript path and its index, the insert is
 *    `on conflict (id) do nothing`, and a cursor read from the store decides what is still unwritten,
 *    so a resumed session neither duplicates nor re-embeds what it already wrote.
 *  - Never fails the session: every error is logged and swallowed.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { EmbeddingApiError } from "@oh-my-pi/pi-ai/embeddings";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import type { HindsightMessage } from "../../hindsight/content";
import { countUserTurns, extractMessages } from "../../hindsight/transcript";
import type { SessionEntry } from "../../session/session-entries";
import type { AgentSessionEvent } from "../../session/agent-session";
import { redactMemorySecrets } from "../redact";
import type { ArchiveClient } from "./client";
import { ArchiveEmbeddingUnavailableError } from "./embedder";

/** A chunk's ceiling in characters, header included; matches the ceiling a recalled hit shows whole. */
export const ARCHIVE_RETAIN_CHUNK_CHARS = 4000;
/** `source` of every row written here; earlier ingestion used `omp` for the same transcripts. */
export const ARCHIVE_RETAIN_SOURCE = "omp";
const SCOPE_SAH = "sah";
const SCOPE_ZYSYS = "zysys";
const SCOPE_PERSONAL = "personal";
const SAH_DIRECTORY = "/developer/software-automation-holdings/";
const ZYSYS_DIRECTORY = "/developer/zysys/";

/** A transcript's first and last stored chunk: enough to tell who wrote it and how far it got. */
const CURSOR_SQL = `select chunk_index, occurred_at, id
    from public.memory_chunks
   where session_path = $1 and kind = 'chunk'
     and (chunk_index = 0
          or chunk_index = (select max(chunk_index) from public.memory_chunks where session_path = $1 and kind = 'chunk'))
   order by chunk_index`;

const INSERT_CHUNK_SQL = `insert into public.memory_chunks
    (id, source, session_path, repository, scope, kind, occurred_at, chunk_index, body, embedding)
  values ($1, $2, $3, $4, $5, 'chunk', $6::timestamptz, $7::int, $8, $9::vector)
  on conflict (id) do nothing
  returning id`;

const INSERT_FACT_SQL = `insert into public.memory_chunks
    (id, source, session_path, repository, scope, kind, occurred_at, chunk_index, body, embedding)
  values ($1, $2, $3, $4, $5, 'fact', $6::timestamptz, 0, $7, $8::vector)
  on conflict (id) do update set
    source = excluded.source,
    session_path = excluded.session_path,
    repository = excluded.repository,
    scope = excluded.scope,
    kind = 'fact',
    occurred_at = excluded.occurred_at,
    body = excluded.body,
    embedding = coalesce(excluded.embedding, public.memory_chunks.embedding)`;

/** Vectorless chunks one retention repairs, so a turn never pays for a backlog. */
export const ARCHIVE_REPAIR_BATCH = 16;

/** How often a text may be refused before its failure is permanent and it leaves the repair queue. */
export const ARCHIVE_EMBED_MAX_ATTEMPTS = 3;

/**
 * Refused embeddings, beside the shared table so it needs no new column. A null `embedding` is pending until
 * `attempts` reaches the maximum here, then permanently failed; deleting the row queues it again.
 */
const CREATE_EMBED_FAILURES_SQL = `create table if not exists public.omp_archive_embed_failures (
     id text primary key,
     attempts int not null,
     reason text not null,
     failed_at timestamptz not null
   )`;

const RECORD_EMBED_FAILURE_SQL = `insert into public.omp_archive_embed_failures as held (id, attempts, reason, failed_at)
   values ($1, 1, $2, now())
   on conflict (id) do update set attempts = held.attempts + 1, reason = excluded.reason, failed_at = excluded.failed_at`;

/** The repair queue of one transcript, so it reads through the path index only. */
const UNEMBEDDED_CHUNKS_SQL = `select id, body from public.memory_chunks as chunk
   where session_path = $1 and kind = 'chunk' and embedding is null
     and not exists (select 1 from public.omp_archive_embed_failures as failed
                      where failed.id = chunk.id and failed.attempts >= $3::int)
   order by chunk_index desc
   limit $2::int`;

const failureTables = new WeakSet<ArchiveClient>();

export async function archiveEnsureFailureTable(client: ArchiveClient): Promise<void> {
	if (failureTables.has(client)) return;
	await client.query(CREATE_EMBED_FAILURES_SQL);
	failureTables.add(client);
}

/**
 * Counts `error` against the row when the provider refused the text itself: a bad-input status while `embed` still
 * answers a plain text. A misconfigured route refuses both, and leaves the row pending.
 */
export async function archiveRecordEmbedFailure(
	client: ArchiveClient,
	id: string,
	error: unknown,
	embed: NonNullable<ArchiveWriteOptions["embed"]>,
): Promise<void> {
	if (!(error instanceof EmbeddingApiError) || ![400, 413, 422].includes(error.status)) return;
	try {
		await embed("ok");
	} catch {
		return;
	}
	await client.query(RECORD_EMBED_FAILURE_SQL, [id, error.message.slice(0, 500)]);
}

const REPAIR_EMBEDDING_SQL = `update public.memory_chunks set embedding = $2::vector
   where id = $1 and embedding is null
  returning id`;

/** The scope label for a directory: `sah`, `zysys`, else `personal`. Case-insensitive, like the disk. */
export function archiveScopeOf(cwd: string, home: string = homedir()): string {
	const normalized = `${cwd.replaceAll("\\", "/").replace(/\/+$/, "")}/`.toLowerCase();
	const base = `${home.replaceAll("\\", "/").replace(/\/+$/, "")}`.toLowerCase();
	if (normalized.startsWith(`${base}${SAH_DIRECTORY}`)) return SCOPE_SAH;
	if (normalized.startsWith(`${base}${ZYSYS_DIRECTORY}`)) return SCOPE_ZYSYS;
	return SCOPE_PERSONAL;
}

/** One stored row's worth of a session: the Nth chunk of its transcript. */
export interface ArchiveChunk {
	index: number;
	/** Entry timestamp of the message the chunk came from, when it had one. */
	at: string | undefined;
	body: string;
}

/** Splits `text` into pieces of at most `limit` characters, preferring a line break past the halfway mark. */
function splitText(text: string, limit: number): string[] {
	const pieces: string[] = [];
	let rest = text.trim();
	while (rest.length > limit) {
		let cut = rest.lastIndexOf("\n", limit);
		if (cut < limit / 2) cut = limit;
		const last = rest.charCodeAt(cut - 1);
		if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
		pieces.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0) pieces.push(rest);
	return pieces;
}

/**
 * Strips runtime-injected `<system-context>...</system-context>` and `<memories>...</memories>` blocks
 * before chunking so recalled memories and tool suggestions are never re-retained into the archive.
 */
const INJECTED_CONTEXT_BLOCKS_RE = /\n*<(system-context|memories)\b[^>]*>[\s\S]*?<\/\1>\n*/g;

export function stripInjectedContextBlocks(text: string): string {
	return text.replace(INJECTED_CONTEXT_BLOCKS_RE, "\n").trim();
}

/**
 * The messages as chunks, numbered from `firstIndex`. A pure function of its input, so the Nth chunk of
 * a whole transcript is the same chunk on every call and a session that only grows keeps every earlier
 * index stable. Secrets are redacted before splitting so one cannot straddle a boundary and escape the
 * pattern.
 */
export function archiveChunksOf(messages: readonly HindsightMessage[], firstIndex = 0): ArchiveChunk[] {
	const chunks: ArchiveChunk[] = [];
	for (const message of messages) {
		const cleaned = stripInjectedContextBlocks(message.content);
		if (cleaned === "") continue;
		const header = `[role: ${message.role}]\n`;
		for (const piece of splitText(redactMemorySecrets(cleaned), ARCHIVE_RETAIN_CHUNK_CHARS - header.length)) {
			chunks.push({ index: firstIndex + chunks.length, at: message.timestamp, body: `${header}${piece}` });
		}
	}
	return chunks;
}

/** A UUID-shaped id that is a pure function of the transcript path and chunk index. */
export function archiveChunkId(sessionPath: string, index: number): string {
	const hex = createHash("sha256").update(`${sessionPath}\u0000${index}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * How far a transcript is stored. `native` means every chunk was numbered by {@link archiveChunksOf}
 * from the start of the transcript, so the index alone says what is stored. Earlier ingestion cut the
 * same transcripts differently (and wrote 32-hex ids); on such a path the index only says where to
 * continue numbering, and message time says which turns are new.
 */
export interface ArchiveCursor {
	/** Highest stored `chunk_index`; -1 when nothing is stored. */
	index: number;
	/** `occurred_at` of that chunk, as an ISO instant. */
	at: string | undefined;
	native: boolean;
}

interface CursorRow {
	chunk_index: number | string;
	occurred_at: string | Date;
	id: string;
}

/** Reads the cursor for `sessionPath`; throws when the store refuses. */
export async function archiveCursorOf(client: ArchiveClient, sessionPath: string): Promise<ArchiveCursor> {
	const rows = await client.query<CursorRow>(CURSOR_SQL, [sessionPath]);
	const first = rows[0];
	const last = rows[rows.length - 1];
	if (first === undefined || last === undefined) return { index: -1, at: undefined, native: true };
	const index = Number(last.chunk_index);
	const at = new Date(last.occurred_at);
	return {
		index,
		at: Number.isNaN(at.getTime()) ? undefined : at.toISOString(),
		native:
			Number(first.chunk_index) === 0 &&
			first.id === archiveChunkId(sessionPath, 0) &&
			last.id === archiveChunkId(sessionPath, index),
	};
}

/** The chunks of `messages` that `cursor` says are not stored yet. */
export function archiveFreshChunks(messages: readonly HindsightMessage[], cursor: ArchiveCursor): ArchiveChunk[] {
	if (cursor.index < 0) return archiveChunksOf(messages);
	if (cursor.native) return archiveChunksOf(messages).filter(chunk => chunk.index > cursor.index);
	const after = cursor.at === undefined ? Number.NEGATIVE_INFINITY : Date.parse(cursor.at);
	const dated: HindsightMessage[] = [];
	for (const message of messages) {
		const stamp = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
		if (stamp > after) dated.push(message);
	}
	return archiveChunksOf(dated, cursor.index + 1);
}

/** Where and as whom a transcript's chunks are written. */
export interface ArchiveChunkTarget {
	sessionPath: string;
	repository: string | undefined;
	scope: string;
}

export interface ArchiveWriteOptions {
	/** Embeds one chunk; absent, or an undefined answer, leaves `embedding` null. */
	embed?: (text: string, signal?: AbortSignal) => Promise<readonly number[] | undefined>;
	now?: () => Date;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A failed embed costs the chunk its vector, not its row: the lexical arm still finds it. */
async function embedChunk(text: string, embed: ArchiveWriteOptions["embed"]): Promise<readonly number[] | undefined> {
	if (embed === undefined) return undefined;
	try {
		const vector = await embed(text);
		return vector !== undefined && vector.length > 0 ? vector : undefined;
	} catch (error) {
		logger.debug("archive: chunk embedding failed", { error: messageOf(error) });
		return undefined;
	}
}

/**
 * Inserts `chunks` in index order and stops at the first failure (it throws), so what is stored is
 * always a prefix of what was meant and the next cursor read resumes exactly after it. Resolves with
 * how many rows landed; a chunk another writer already stored is not counted.
 */
export async function archiveWriteChunks(
	client: ArchiveClient,
	target: ArchiveChunkTarget,
	chunks: readonly ArchiveChunk[],
	options: ArchiveWriteOptions = {},
): Promise<number> {
	let landed = 0;
	let unembedded = 0;
	for (const chunk of chunks) {
		const embedding = await embedChunk(chunk.body, options.embed);
		if (embedding === undefined) unembedded += 1;
		const rows = await client.query(INSERT_CHUNK_SQL, [
			archiveChunkId(target.sessionPath, chunk.index),
			ARCHIVE_RETAIN_SOURCE,
			target.sessionPath,
			target.repository ?? null,
			target.scope,
			chunk.at ?? (options.now?.() ?? new Date()).toISOString(),
			chunk.index,
			chunk.body,
			embedding === undefined ? null : `[${embedding.join(",")}]`,
		]);
		landed += rows.length;
	}
	if (options.embed !== undefined && unembedded > 0) {
		logger.warn("archive: chunks stored without a vector, awaiting repair", { count: unembedded });
	}
	return landed;
}

/**
 * Embeds up to `ARCHIVE_REPAIR_BATCH` of one transcript's vectorless chunks and resolves with how many it filled.
 * An unavailable embedder leaves the rest queued; a text a route rejects is skipped so it cannot block the others,
 * and stops being tried after `ARCHIVE_EMBED_MAX_ATTEMPTS` rejections.
 */
export async function archiveRepairChunks(
	client: ArchiveClient,
	sessionPath: string,
	embed: NonNullable<ArchiveWriteOptions["embed"]>,
): Promise<number> {
	await archiveEnsureFailureTable(client);
	const pending = await client.query<{ id: string; body: string }>(UNEMBEDDED_CHUNKS_SQL, [
		sessionPath,
		ARCHIVE_REPAIR_BATCH,
		ARCHIVE_EMBED_MAX_ATTEMPTS,
	]);
	let repaired = 0;
	for (const row of pending) {
		try {
			const vector = await embed(row.body);
			if (vector === undefined || vector.length === 0) continue;
			repaired += (await client.query(REPAIR_EMBEDDING_SQL, [row.id, `[${vector.join(",")}]`])).length;
		} catch (error) {
			logger.debug("archive: chunk repair failed", { id: row.id, error: messageOf(error) });
			if (error instanceof ArchiveEmbeddingUnavailableError) break;
			await archiveRecordEmbedFailure(client, row.id, error, embed);
		}
	}
	return repaired;
}

export interface ArchiveFactInput {
	content: string;
	context?: string;
	scope?: string;
	repository?: string;
	source?: string;
	sessionPath?: string;
}

export function archiveFactId(source: string, sessionPath: string, body: string): string {
	const hex = createHash("sha256").update(`${source}\u0000${sessionPath}\u0000${body}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Writes a single distilled fact (`kind='fact'`), idempotent on `(source, sessionPath, body)`.
 * Returns 0 when the fact is blank after secret redaction, else 1.
 */
export async function archiveWriteFact(
	client: ArchiveClient,
	cwd: string,
	input: ArchiveFactInput,
	options: ArchiveWriteOptions = {},
): Promise<{ stored: number; id?: string }> {
	const content = redactMemorySecrets(input.content).trim();
	if (content === "") return { stored: 0 };
	const contextText = input.context ? redactMemorySecrets(input.context).trim() : "";
	const body = contextText === "" ? content : `[context: ${contextText}]\n${content}`;
	const source = (input.source?.trim() || "retain").toLowerCase();
	const sessionPath = input.sessionPath?.trim() || `${source}:${cwd}`;
	const scope = input.scope === "global" ? "global" : (input.scope ?? archiveScopeOf(cwd));
	const id = archiveFactId(source, sessionPath, body);
	const embedding = await embedChunk(body, options.embed);
	const occurredAt = (options.now?.() ?? new Date()).toISOString();
	await client.query(INSERT_FACT_SQL, [
		id,
		source,
		sessionPath,
		input.repository ?? null,
		scope,
		occurredAt,
		body,
		embedding === undefined ? null : `[${embedding.join(",")}]`,
	]);
	return { stored: 1, id };
}

/** The slice of a session the retainer reads; `AgentSession` satisfies it. */
export interface ArchiveRetainSession {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	readonly sessionManager: { getEntries(): SessionEntry[] } & { getSessionFile(): string | undefined };
}

export interface ArchiveRetainerOptions extends ArchiveWriteOptions {
	client: ArchiveClient;
	session: ArchiveRetainSession;
	repository: string | undefined;
	scope: string;
	/** Read on every `agent_end`, so a setting changed mid-session takes effect. */
	enabled: () => boolean;
	/** Read on every `agent_end`; below 1 counts as 1. */
	everyNTurns: () => number;
}

export class ArchiveRetainer {
	readonly #options: ArchiveRetainerOptions;
	#unsubscribe: (() => void) | undefined;
	#lastRetainedTurn = 0;
	/** `agent_end` events can overlap a slow write; runs are serialized so the cursor is never raced. */
	#queue: Promise<unknown> = Promise.resolve();

	constructor(options: ArchiveRetainerOptions) {
		this.#options = options;
	}

	attach(): void {
		this.detach();
		this.#unsubscribe = this.#options.session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "agent_end") void this.retain();
		});
	}

	detach(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
	}

	/**
	 * Writes the transcript's unretained chunks when retention is on and enough user turns have passed
	 * (`force` skips the turn threshold). Resolves with how many rows landed; never rejects.
	 */
	retain(force = false): Promise<number> {
		const run = this.#queue.then(() => this.#retainOnce(force));
		this.#queue = run;
		// `omp -p` exits right after the turn ends: exit waits for this write, up to the cleanup deadline.
		const release = postmortem.register("archive-retain", async () => {
			await run;
		});
		void run.finally(release);
		return run;
	}

	async #retainOnce(force: boolean): Promise<number> {
		try {
			const { client, session } = this.#options;
			if (!this.#options.enabled() || client.url === undefined) return 0;
			const sessionPath = session.sessionManager.getSessionFile();
			if (sessionPath === undefined) return 0;
			const turns = countUserTurns(session.sessionManager.getEntries());
			const threshold = Math.max(1, Math.floor(this.#options.everyNTurns()));
			if (turns <= this.#lastRetainedTurn || (!force && turns - this.#lastRetainedTurn < threshold)) return 0;

			const cursor = await archiveCursorOf(client, sessionPath);
			const fresh = archiveFreshChunks(extractMessages(session.sessionManager.getEntries()), cursor);
			const landed = await archiveWriteChunks(
				client,
				{ sessionPath, repository: this.#options.repository, scope: this.#options.scope },
				fresh,
				this.#options,
			);
			this.#lastRetainedTurn = turns;
			if (this.#options.embed) await archiveRepairChunks(client, sessionPath, this.#options.embed);
			return landed;
		} catch (error) {
			logger.warn("archive: retention failed", { error: messageOf(error) });
			return 0;
		}
	}
}
