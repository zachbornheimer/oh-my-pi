import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { TranscriptRecord } from "@oh-my-pi/pi-natives";
import type { ArchiveDatabase } from "./archive-database";
import type { ArchiveScope, ArchiveSession } from "./archive";

export interface StoredSession {
	path: string;
	mtime_ms: number;
	title: string | null;
	content: string;
}
export interface ArchiveConversation {
	session: ArchiveSession;
	records: TranscriptRecord[];
}
const CATALOG_PAGE = 64;
const TOP_LEVEL_SESSION = /_[\da-f-]{36}\.jsonl$/i;
const ConversationRow = type({
	path: "string",
	header: "string",
	messages: "number | string",
	role: "'user' | 'assistant' | null",
	at: "string | null",
	text: "string | null",
});
const SessionHeader = type({ id: "string", cwd: "string", "timestamp?": "string | null" });
const CATALOG_SQL = `SELECT path, mtime_ms, title, content FROM public.omp_session_files
 WHERE path > $1 AND ($2::bigint IS NULL OR mtime_ms >= $2)
 AND path ~ '_[0-9a-fA-F-]{36}\\.jsonl$' ORDER BY path LIMIT $3`;
const COVERAGE_SQL = `SELECT files.path FROM public.omp_session_files files
 LEFT JOIN public.omp_archive_coverage covered ON covered.path=files.path
 WHERE files.path=ANY($1::text[]) AND (covered.path IS NULL OR covered.byte_len<>files.byte_len
 OR covered.mtime_ms<>files.mtime_ms OR covered.projection_version<>public.omp_archive_projection_version()) LIMIT 1`;
const CONVERSATION_ROWS_SQL = `SELECT selected.path,
 json_build_object('id',header.session_id,'cwd',header.cwd,'timestamp',to_timestamp(header.at_ms/1000.0))::text AS header,
 counts.messages, message.role, to_timestamp(message.at_ms/1000.0)::text AS at, message.text
 FROM unnest($1::text[]) AS selected(path)
 JOIN public.omp_archive_entries header ON header.path=selected.path AND header.kind='session'
 CROSS JOIN LATERAL (SELECT count(*)::integer AS messages FROM public.omp_archive_entries WHERE path=selected.path AND kind='message') counts
 LEFT JOIN public.omp_archive_entries message ON message.path=selected.path AND message.role=ANY($2::text[])
 ORDER BY selected.path,message.at_ms,message.seq,message.part`;

function storedSession(value: unknown): StoredSession {
	if (!value || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" ||
		!("mtime_ms" in value) || !("content" in value) || typeof value.content !== "string")
		throw new Error("Archive catalog returned an invalid session row");
	const mtime_ms = Number(value.mtime_ms);
	if (!Number.isFinite(mtime_ms)) throw new Error(`Archive catalog returned an invalid modification time for ${value.path}`);
	return { path: value.path, mtime_ms, content: value.content,
		title: "title" in value && typeof value.title === "string" ? value.title : null };
}


/** Read-only storage identities and verified indexed conversations. */
export class NeonArchiveQueries {
	constructor(private readonly database: ArchiveDatabase) {}

	async listStoredSessions(scope: ArchiveScope): Promise<StoredSession[]> {
		const sessions: StoredSession[] = [];
		let after = "";
		for (;;) {
			const rows = (await this.database.unsafe(CATALOG_SQL, [after, scope.window?.since ?? null, CATALOG_PAGE])).map(storedSession);
			sessions.push(...rows);
			if (rows.length < CATALOG_PAGE) return sessions.sort((a, b) => b.mtime_ms - a.mtime_ms);
			after = rows[rows.length - 1].path;
		}
	}

async listTranscriptLines(sessionPath: string): Promise<string[]> {
	return (await this.database.unsafe(
		"SELECT line FROM public.omp_session_files_entries WHERE path = $1 ORDER BY seq", [sessionPath],
	)).map(value => {
		if (!value || typeof value !== "object" || !("line" in value) || typeof value.line !== "string")
			throw new Error("Archive entries returned an invalid transcript row");
		return value.line;
	});
}
	async resolveSession(id: string): Promise<StoredSession> {
		const pattern = `%_${id.replace(/[\\%_]/g, "\\$&")}%.jsonl`;
		const rows = (await this.database.unsafe(
			`SELECT path, mtime_ms, title, content FROM public.omp_session_files WHERE path = $1 OR path LIKE $2`, [id, pattern],
		)).map(storedSession).filter(session => session.path === id || (TOP_LEVEL_SESSION.test(session.path) &&
			path.basename(session.path).slice(path.basename(session.path).lastIndexOf("_") + 1, -6).startsWith(id)));
		if (rows.length !== 1) throw new Error(rows.length
			? `Archive session ${JSON.stringify(id)} matches ${rows.length} stored sessions; use a longer id.`
			: `No stored session matches ${JSON.stringify(id)}.`);
		return rows[0];
	}

	async listCompleteConversations(scope: ArchiveScope, roles: readonly ("user" | "assistant")[]): Promise<ArchiveConversation[]> {
		const files = await this.listStoredSessions(scope);
		const sessions = new Map<string, ArchiveConversation>();
		for (let offset = 0; offset < files.length; offset += CATALOG_PAGE) {
			const batch = files.slice(offset, offset + CATALOG_PAGE);
			const fileByPath = new Map(batch.map(file => [file.path, file]));
			const paths = [...fileByPath.keys()];
			if ((await this.database.unsafe(COVERAGE_SQL, [paths])).length) throw new Error(
				"Durable archive coverage is incomplete for this window; run archive:index backfill for the uncovered storage paths. No empty search result was returned.",
			);
			for (const value of await this.database.unsafe(CONVERSATION_ROWS_SQL, [paths, roles])) {
				const row = ConversationRow(value);
				if (row instanceof type.errors) throw new Error(`Invalid archive conversation: ${row.summary}`);
				const file = fileByPath.get(row.path);
				if (!file) throw new Error(`Archive conversation returned an unrequested path: ${row.path}`);
				let loaded = sessions.get(row.path);
				if (!loaded) {
					const header = SessionHeader(JSON.parse(row.header));
					if (header instanceof type.errors) throw new Error(`Invalid stored session header: ${header.summary}`);
					const messages = Number(row.messages);
					if (!Number.isSafeInteger(messages) || messages < 0) throw new Error(`Invalid stored message count for ${row.path}`);
					const session: ArchiveSession = {
						id: header.id, file: row.path, project: header.cwd, title: file.title || "",
						created: header.timestamp ?? new Date(file.mtime_ms).toISOString(),
						modified: new Date(file.mtime_ms).toISOString(), messages, status: null, recap: null,
					};
					loaded = { session, records: [] };
					sessions.set(row.path, loaded);
				}
				if (row.role && row.text) loaded.records.push({ kind: row.role, at: row.at ? Date.parse(row.at) : 0, text: row.text });
			}
		}
		return [...sessions.values()].sort((a, b) => Date.parse(b.session.modified) - Date.parse(a.session.modified));
	}
}
