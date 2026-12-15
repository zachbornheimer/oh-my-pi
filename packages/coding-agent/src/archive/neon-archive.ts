import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { transcriptMessages, TranscriptRecordKind, type TranscriptRecord } from "@oh-my-pi/pi-natives";
import { type } from "@oh-my-pi/omptype";
import { ToolError } from "../tools/tool-errors";
import { readSessionInfo } from "../session/session-listing";
import { FileSessionStorage } from "../session/session-storage";
import { matchingExcerpt, wordQuery } from "../session/search-query";
import type { TimeWindow } from "../session/time-window";
import { renderTranscriptRecords, type TranscriptDetailRequest } from "../session/transcript-view";
import { listSessionRecaps } from "../session/session-index";
import { HistoryStorage } from "../session/history-storage";
import {
	listing,
	type ArchiveScope,
	type ArchiveSession,
	type ArchiveSearchHit,
	type ArchivePrompt,
	type ArchiveView,
	type ArchiveProject,
	type ArchiveSessionDetail,
} from "./archive";
import type { ActivityScope, Transcripts } from "./activity";

/** Read-only query port; no session mutation or index maintenance belongs to an archive read. */
export interface ArchiveDatabase {
	unsafe(query: string, values?: unknown[]): Promise<unknown[]>;
}
interface StoredFile {
	path: string;
	mtime_ms: number;
	title: string | null;
	content: string;
}
interface StoredLine {
	line: string;
	messages: number;
}
const CATALOG_PAGE = 64;
const CONVERSATION_BATCH = 64;
const ConversationRow = type({
	path: "string",
	header: "string",
	messages: "number | string",
	role: "'user' | 'assistant' | null",
	at: "string | null",
	text: "string | null",
});
const SessionHeader = type({ id: "string", cwd: "string", "timestamp?": "string", "parentSession?": "string" });
const CONVERSATION_ROWS_SQL = `SELECT selected.path,
 json_build_object('id',header.session_id,'cwd',header.cwd,'timestamp',to_timestamp(header.at_ms/1000.0))::text AS header,
 counts.messages, message.role, to_timestamp(message.at_ms/1000.0)::text AS at, message.text
 FROM unnest($1::text[]) AS selected(path)
 JOIN public.omp_archive_entries header ON header.path=selected.path AND header.kind='session'
 CROSS JOIN LATERAL (SELECT count(*)::integer AS messages FROM public.omp_archive_entries WHERE path=selected.path AND kind='message') counts
 LEFT JOIN public.omp_archive_entries message ON message.path=selected.path AND message.role=ANY($2::text[])
 ORDER BY selected.path,message.at_ms,message.seq,message.part`;
const COVERAGE_SQL = `SELECT files.path FROM public.omp_session_files files
 LEFT JOIN public.omp_archive_coverage covered ON covered.path=files.path
 WHERE files.path=ANY($1::text[]) AND (covered.path IS NULL OR covered.byte_len<>files.byte_len OR covered.mtime_ms<>files.mtime_ms) LIMIT 1`;
const ALL_RECORDS = 0xffff_ffff;
const TOP_LEVEL_SESSION = /_[\da-f-]{36}\.jsonl$/i;
const CATALOG_SQL = `SELECT path, mtime_ms, title, content FROM public.omp_session_files
 WHERE path > $1 AND ($2::bigint IS NULL OR mtime_ms >= $2)
 AND path ~ '_[0-9a-fA-F-]{36}\\.jsonl$' ORDER BY path LIMIT $3`;
const ENTRY_SQL = `SELECT line, count(*) FILTER (WHERE line ~ '^\\{\\s*"type"\\s*:\\s*"message"') OVER () AS messages
 FROM public.omp_session_files_entries WHERE path = $1 ORDER BY seq`;
// Count every message before selecting conversation text; tool output never enters the word-search path.
const CONVERSATION_SQL = `SELECT line, messages FROM (
 SELECT seq, line, count(*) FILTER (WHERE line ~ '^\\{\\s*"type"\\s*:\\s*"message"') OVER () AS messages
 FROM public.omp_session_files_entries WHERE path = $1
 ) e WHERE line ~ '^\\{\\s*"type"\\s*:\\s*"(session|title)"'
 OR (line ~ '^\\{\\s*"type"\\s*:\\s*"message"' AND line ~ '"role"\\s*:\\s*"(user|assistant)"') ORDER BY seq`;
function storedFile(value: unknown): StoredFile {
	if (
		!value ||
		typeof value !== "object" ||
		!("path" in value) ||
		typeof value.path !== "string" ||
		!("mtime_ms" in value) ||
		!("content" in value) ||
		typeof value.content !== "string"
	)
		throw new ToolError("Archive catalog returned an invalid session row");
	const mtime_ms = Number(value.mtime_ms);
	if (!Number.isFinite(mtime_ms))
		throw new ToolError(`Archive catalog returned an invalid modification time for ${value.path}`);
	return {
		path: value.path,
		mtime_ms,
		content: value.content,
		title: "title" in value && typeof value.title === "string" ? value.title : null,
	};
}
function storedLine(value: unknown): StoredLine {
	if (
		!value ||
		typeof value !== "object" ||
		!("line" in value) ||
		typeof value.line !== "string" ||
		!("messages" in value)
	)
		throw new ToolError("Archive entries returned an invalid transcript row");
	return { line: value.line, messages: Number(value.messages) };
}
function inWindow(at: number, window: TimeWindow | undefined): boolean {
	return (window?.since === undefined || at >= window.since) && (window?.until === undefined || at < window.until);
}
function newest<T extends { modified: string }>(records: T[], limit: number): T[] {
	return records.sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified)).slice(0, limit);
}

/** Durable session discovery; paths are identities, never assumed to exist on the reader's host. */
export class NeonArchive {
	constructor(readonly database: ArchiveDatabase) {}
	/** Hydrate only catalogued paths; snapshots exist only for the native scanner's lifetime. */
	async activity<T>(scope: ActivityScope, work: (transcripts: Transcripts) => Promise<T>): Promise<T> {
		const transcripts: Transcripts = { files: [], origins: [] };
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-activity-"));
		const hydrate = async (file: StoredFile) => {
			const local = path.join(dir, `${transcripts.files.length}.jsonl`);
			await this.hydrate(file, true, local);
			return local;
		};
		try {
			for (const file of await this.files(scope)) {
				const local = await hydrate(file);
				const info = await readSessionInfo(local, new FileSessionStorage());
				if (!info || !this.accepts({ project: info.cwd, created: info.created.toISOString() }, scope)) continue;
				const main = transcripts.files.length;
				transcripts.files.push({ path: local, newest: file.mtime_ms });
				transcripts.origins.push({ session: info.id, agent: null, main, file: file.path });
				if (!scope.subagents) continue;
				const prefix = file.path.slice(0, -6) + "/";
				const rows = await this.database.unsafe(
					"SELECT path,mtime_ms,title,content FROM public.omp_session_files WHERE starts_with(path,$1) AND ($2::bigint IS NULL OR mtime_ms >= $2) ORDER BY path",
					[prefix, scope.window?.since ?? null],
				);
				for (const value of rows) {
					const sub = storedFile(value);
					if (!sub.path.endsWith(".jsonl")) continue;
					transcripts.files.push({ path: await hydrate(sub), newest: sub.mtime_ms });
					transcripts.origins.push({
						session: info.id,
						agent: sub.path.slice(prefix.length, -6),
						main,
						file: sub.path,
					});
				}
			}
			return await work(transcripts);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
	async files(scope: ArchiveScope): Promise<StoredFile[]> {
		const files: StoredFile[] = [];
		let after = "";
		for (;;) {
			const rows = (await this.database.unsafe(CATALOG_SQL, [after, scope.window?.since ?? null, CATALOG_PAGE])).map(
				storedFile,
			);
			for (const file of rows) if (TOP_LEVEL_SESSION.test(file.path)) files.push(file);
			if (rows.length < CATALOG_PAGE) return files.sort((a, b) => b.mtime_ms - a.mtime_ms);
			after = rows[rows.length - 1].path;
		}
	}
	async resolve(id: string): Promise<StoredFile> {
		const pattern = `%_${id.replace(/[\\%_]/g, "\\$&")}%.jsonl`;
		const rows = (
			await this.database.unsafe(
				`SELECT path, mtime_ms, title, content FROM public.omp_session_files WHERE path = $1 OR path LIKE $2`,
				[id, pattern],
			)
		)
			.map(storedFile)
			.filter(
				file =>
					file.path === id ||
					(TOP_LEVEL_SESSION.test(file.path) &&
						path
							.basename(file.path)
							.slice(path.basename(file.path).lastIndexOf("_") + 1, -6)
							.startsWith(id)),
			);
		if (rows.length !== 1)
			throw new ToolError(
				rows.length
					? `Archive session ${JSON.stringify(id)} matches ${rows.length} stored sessions; use a longer id.`
					: `No stored session matches ${JSON.stringify(id)}.`,
			);
		return rows[0];
	}
	async hydrate(file: StoredFile, complete: boolean, local: string): Promise<number> {
		const rows = (await this.database.unsafe(complete ? ENTRY_SQL : CONVERSATION_SQL, [file.path])).map(storedLine);
		const handle = await fs.open(local, "w", 0o600);
		try {
			for (let offset = 0; offset < rows.length; offset += CATALOG_PAGE)
				await handle.writev(rows.slice(offset, offset + CATALOG_PAGE).map(row => Buffer.from(row.line)));
			// Append rows precede the catalog's legacy/trailing fragment.
			await handle.write(file.content);
		} finally {
			await handle.close();
		}
		await fs.utimes(local, file.mtime_ms / 1000, file.mtime_ms / 1000);
		const trailing = (file.content.match(/^\{\s*"type"\s*:\s*"message"/gm) ?? []).length;
		return (rows[0]?.messages ?? 0) + trailing;
	}
	async snapshot<T>(
		file: StoredFile,
		complete: boolean,
		work: (local: string, messages: number) => Promise<T>,
	): Promise<T> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-read-"));
		try {
			const local = path.join(dir, "session.jsonl");
			return await work(local, await this.hydrate(file, complete, local));
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
	async records(
		file: StoredFile,
		complete = false,
	): Promise<{ session: ArchiveSession; records: TranscriptRecord[] } | undefined> {
		return this.snapshot(file, complete, async (local, messages) => {
			const info = await readSessionInfo(local, new FileSessionStorage());
			if (!info) return undefined;
			const records = await transcriptMessages({ path: local, limit: ALL_RECORDS });
			const created = Number.isNaN(info.created.getTime()) ? file.mtime_ms : info.created.getTime();
			const recap = listSessionRecaps({ sessionIds: [info.id], limit: 1 })[0]?.recap ?? null;
			return {
				session: {
					id: info.id,
					file: file.path,
					project: info.cwd,
					title: file.title || info.title || info.firstMessage,
					created: new Date(created).toISOString(),
					modified: new Date(file.mtime_ms).toISOString(),
					messages,
					status: info.status ?? null,
					recap,
				},
				records,
			};
		});
	}
	async conversations(
		scope: ArchiveScope,
		roles: string[],
	): Promise<{ session: ArchiveSession; records: TranscriptRecord[] }[]> {
		const files = await this.files(scope);
		const sessions = new Map<string, { session: ArchiveSession; records: TranscriptRecord[] }>();
		const fileByPath = new Map(files.map(file => [file.path, file]));
		for (let offset = 0; offset < files.length; offset += CONVERSATION_BATCH) {
			const paths = files.slice(offset, offset + CONVERSATION_BATCH).map(file => file.path);
			if ((await this.database.unsafe(COVERAGE_SQL, [paths])).length)
				throw new ToolError(
					"Durable archive coverage is incomplete for this window; run archive:index backfill for the uncovered storage paths. No empty search result was returned.",
				);
			const rows = await this.database.unsafe(CONVERSATION_ROWS_SQL, [paths, roles]);
			for (const value of rows) {
				const row = ConversationRow(value);
				if (row instanceof type.errors) throw new ToolError(`Invalid archive conversation: ${row.summary}`);
				let loaded = sessions.get(row.path);
				if (!loaded) {
					const header = SessionHeader(JSON.parse(row.header));
					if (header instanceof type.errors)
						throw new ToolError(`Invalid stored session header: ${header.summary}`);
					const file = fileByPath.get(row.path)!;
					const session: ArchiveSession = {
						id: header.id,
						file: row.path,
						project: header.cwd,
						title: file.title || "",
						created: header.timestamp ?? new Date(file.mtime_ms).toISOString(),
						modified: new Date(file.mtime_ms).toISOString(),
						messages: Number(row.messages),
						status: null,
						recap: listSessionRecaps({ sessionIds: [header.id], limit: 1 })[0]?.recap ?? null,
					};
					if (!this.accepts(session, scope)) continue;
					loaded = { session, records: [] };
					sessions.set(row.path, loaded);
				}
				if (row.role && row.text)
					loaded.records.push({
						kind: row.role === "user" ? TranscriptRecordKind.User : TranscriptRecordKind.Assistant,
						at: row.at ? Date.parse(row.at) : 0,
						text: row.text,
					});
			}
		}
		return [...sessions.values()].sort((a, b) => Date.parse(b.session.modified) - Date.parse(a.session.modified));
	}
	accepts(session: Pick<ArchiveSession, "project" | "created">, scope: ArchiveScope): boolean {
		const project = (value: string) => value.replace(/^\/(?:Users|home)\/[^/]+\//, "~/");
		return (
			(scope.cwd === undefined || project(session.project) === project(scope.cwd)) &&
			(scope.window?.until === undefined || Date.parse(session.created) < scope.window.until)
		);
	}
	async sessions(scope: ArchiveScope): Promise<ArchiveView<ArchiveSession[]>> {
		const records: ArchiveSession[] = [];
		for (const loaded of await this.conversations(scope, ["user", "assistant"])) {
			if (loaded.records.some(record => record.kind === "assistant")) records.push(loaded.session);
			if (records.length >= scope.limit) break;
		}
		return this.view(records, "sessions");
	}
	async projects(scope: ArchiveScope): Promise<ArchiveView<ArchiveProject[]>> {
		const groups = new Map<string, ArchiveProject>();
		for (const loaded of await this.conversations(scope, ["user", "assistant"])) {
			if (!loaded.records.some(record => record.kind === "assistant")) continue;
			const previous = groups.get(loaded.session.project);
			if (previous) previous.sessions++;
			else
				groups.set(loaded.session.project, {
					path: loaded.session.project,
					sessions: 1,
					lastActive: loaded.session.modified,
					latest: loaded.session,
				});
		}
		return this.view([...groups.values()].slice(0, scope.limit), "projects");
	}
	async search(query: string, scope: ArchiveScope): Promise<ArchiveView<ArchiveSearchHit[]>> {
		const words = wordQuery(query);
		if (!words) return this.view([], "sessions");
		const recaps = listSessionRecaps({ cwd: scope.cwd, window: scope.window });
		const records: ArchiveSearchHit[] = [];
		for (const loaded of await this.conversations(scope, ["user", "assistant"])) {
			const matches: ArchiveSearchHit["matches"] = [];
			if (words.test(loaded.session.title)) matches.push({ source: "title", text: loaded.session.title, at: null });
			for (const recap of recaps)
				if (recap.sessionId === loaded.session.id && words.test(recap.recap))
					matches.push({ source: "recap", text: recap.recap, at: new Date(recap.createdAt * 1000).toISOString() });
			for (const record of loaded.records.toReversed())
				if (
					(record.kind === "user" || record.kind === "assistant") &&
					record.text &&
					inWindow(record.at, scope.window) &&
					words.test(record.text)
				)
					matches.push({
						source: record.kind,
						text: matchingExcerpt(record.text, words),
						at: record.at ? new Date(record.at).toISOString() : null,
					});
			if (matches.length) records.push({ ...loaded.session, matches });
			if (records.length >= scope.limit) break;
		}
		return this.view(newest(records, scope.limit), "sessions");
	}
	async prompts(query: string | undefined, scope: ArchiveScope): Promise<ArchiveView<ArchivePrompt[]>> {
		const words = query === undefined ? undefined : wordQuery(query);
		const prompts = new Map<string, ArchivePrompt>();
		const history = HistoryStorage.open();
		const filter = { cwd: scope.cwd, window: scope.window };
		for (const entry of query === undefined
			? history.getRecent(scope.limit, filter)
			: words
				? history.searchWords(words, scope.limit, filter)
				: [])
			prompts.set(entry.prompt, {
				text: entry.prompt,
				at: new Date(entry.created_at * 1000).toISOString(),
				project: entry.cwd ?? null,
				session: entry.sessionId ?? null,
				uses: entry.useCount,
			});
		for (const loaded of await this.conversations(scope, ["user"])) {
			for (const record of loaded.records) {
				if (
					record.kind !== "user" ||
					!record.text ||
					!inWindow(record.at, scope.window) ||
					(query !== undefined && !words?.test(record.text))
				)
					continue;
				const at = new Date(record.at).toISOString();
				const previous = prompts.get(record.text);
				const current = {
					text: record.text,
					at,
					project: loaded.session.project,
					session: loaded.session.id,
					uses: Math.max(previous?.uses ?? 0, 1),
				};
				prompts.set(record.text, previous && previous.at > at ? previous : current);
			}
		}
		return this.view([...prompts.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, scope.limit), "prompts");
	}
	async session(id: string, limit: number): Promise<ArchiveView<ArchiveSessionDetail>> {
		const loaded = await this.records(await this.resolve(id));
		if (!loaded) throw new ToolError(`Not a readable stored session: ${id}`);
		const recaps = listSessionRecaps({ sessionIds: [loaded.session.id] })
			.reverse()
			.map(row => ({
				text: row.recap,
				at: new Date(row.createdAt * 1000).toISOString(),
				session: row.sessionId,
				project: row.cwd,
			}));
		const prompts = loaded.records
			.filter(record => record.kind === "user" && record.text)
			.slice(-limit)
			.map(record => ({
				text: record.text!,
				at: new Date(record.at).toISOString(),
				session: loaded.session.id,
				project: loaded.session.project,
				uses: 1,
			}));
		const record = { ...loaded.session, parent: null, recaps, prompts };
		return { records: record, text: JSON.stringify(record) };
	}
	async messages(
		id: string,
		options: { kinds?: readonly string[]; window?: TimeWindow; limit: number; signal?: AbortSignal },
	) {
		const file = await this.resolve(id);
		return this.snapshot(file, true, async local => {
			const found = await transcriptMessages({
				path: local,
				kinds: options.kinds as TranscriptRecordKind[] | undefined,
				...options.window,
				limit: options.limit,
				signal: options.signal,
			});
			return this.view(
				found.map(record => ({
					entry: record.entry ?? null,
					at: record.at ? new Date(record.at).toISOString() : null,
					kind: record.kind,
					text: record.text ?? null,
					tool: record.tool ?? null,
					callId: record.callId ?? null,
					args: record.args === undefined ? null : (JSON.parse(record.args) as Record<string, unknown>),
					isError: record.isError ?? null,
				})),
				"messages",
			);
		});
	}
	view<T>(records: T[], label: string): ArchiveView<T[]> {
		return {
			records,
			text: listing(records, `No stored ${label}.`, `Stored ${label}:`, record => [JSON.stringify(record)]),
		};
	}
	async transcript(
		id: string,
		options: {
			budget: number;
			detail: TranscriptDetailRequest;
			turns: number | readonly [number, number] | undefined;
			window: TimeWindow | undefined;
			signal?: AbortSignal;
		},
	) {
		const file = await this.resolve(id);
		const loaded = await this.records(file, true);
		if (!loaded) throw new ToolError(`Not a readable stored session: ${file.path}`);
		const view = renderTranscriptRecords(loaded.records, { ...options, title: "Transcript" });
		return { text: view.text, records: { file: file.path, ...view } };
	}
}

/** One bounded read-only connection per invocation. A configured store failing is not an empty local archive. */
export async function withNeonArchive<T>(dsn: string, work: (archive: NeonArchive) => Promise<T>): Promise<T> {
	const database = new Bun.SQL(dsn, { max: 1, connectionTimeout: 10, idleTimeout: 5 });
	try {
		await database.unsafe("SET statement_timeout = 15000");
		return await work(new NeonArchive(database));
	} catch (error) {
		throw new ToolError(`Reading durable archive failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		await database.close();
	}
}
