import { matchingExcerpt, wordQuery } from "../session/search-query";
import type { TimeWindow } from "../session/time-window";
import { renderTranscriptRecords, type TranscriptDetailRequest } from "../session/transcript-view";
import { listSessionRecaps } from "../session/session-index";
import { HistoryStorage } from "../session/history-storage";
import { listing, type ArchiveScope, type ArchiveSession, type ArchiveSearchHit, type ArchivePrompt,
	type ArchiveView, type ArchiveProject, type ArchiveSessionDetail } from "./archive";
import type { NeonArchiveQueries, StoredSession } from "./neon-archive-queries";
import type { NeonTranscriptSource, MessageOptions } from "./neon-transcript-source";

function inWindow(at: number, window: TimeWindow | undefined): boolean {
	return (window?.since === undefined || at >= window.since) && (window?.until === undefined || at < window.until);
}

function matchesArchiveScope(session: ArchiveSession, scope: ArchiveScope): boolean {
	const project = (value: string) => value.replace(/^\/(?:Users|home)\/[^/]+\//, "~/");
	return (scope.cwd === undefined || project(session.project) === project(scope.cwd)) &&
		(scope.window?.until === undefined || Date.parse(session.created) < scope.window.until);
}

/** Archive views over verified durable conversations; storage paths need not exist on this host. */
export class NeonArchive {
	constructor(
		private readonly queries: Pick<NeonArchiveQueries, "listCompleteConversations" | "resolveSession">,
		private readonly transcripts: Pick<NeonTranscriptSource, "readSession" | "readMessages">,
	) {}

	async sessions(scope: ArchiveScope): Promise<ArchiveView<ArchiveSession[]>> {
		const records: ArchiveSession[] = [];
		for (const loaded of await this.queries.listCompleteConversations(scope, ["user", "assistant"])) {
			if (!matchesArchiveScope(loaded.session, scope)) continue;
			if (loaded.records.some(record => record.kind === "assistant")) records.push(loaded.session);
			if (records.length >= scope.limit) break;
		}
		return this.view(records, "sessions");
	}

	async projects(scope: ArchiveScope): Promise<ArchiveView<ArchiveProject[]>> {
		const groups = new Map<string, ArchiveProject>();
		for (const loaded of await this.queries.listCompleteConversations(scope, ["user", "assistant"])) {
			if (!matchesArchiveScope(loaded.session, scope)) continue;
			if (!loaded.records.some(record => record.kind === "assistant")) continue;
			const previous = groups.get(loaded.session.project);
			if (previous) previous.sessions++;
			else groups.set(loaded.session.project, {
				path: loaded.session.project, sessions: 1, lastActive: loaded.session.modified, latest: loaded.session,
			});
		}
		return this.view([...groups.values()].slice(0, scope.limit), "projects");
	}

	async search(query: string, scope: ArchiveScope): Promise<ArchiveView<ArchiveSearchHit[]>> {
		const words = wordQuery(query);
		if (!words) return this.view([], "sessions");
		const recaps = new Map<string, ReturnType<typeof listSessionRecaps>>();
		for (const recap of listSessionRecaps({ cwd: scope.cwd, window: scope.window })) {
			const sessionRecaps = recaps.get(recap.sessionId);
			if (sessionRecaps) sessionRecaps.push(recap);
			else recaps.set(recap.sessionId, [recap]);
		}
		const records: ArchiveSearchHit[] = [];
		for (const loaded of await this.queries.listCompleteConversations(scope, ["user", "assistant"])) {
			if (!matchesArchiveScope(loaded.session, scope)) continue;
			const matches: ArchiveSearchHit["matches"] = [];
			if (words.test(loaded.session.title)) matches.push({ source: "title", text: loaded.session.title, at: null });
			for (const recap of recaps.get(loaded.session.id) ?? [])
				if (words.test(recap.recap)) matches.push({ source: "recap", text: recap.recap, at: new Date(recap.createdAt * 1000).toISOString() });
			for (let index = loaded.records.length - 1; index >= 0; index--) {
				const record = loaded.records[index];
				if ((record.kind === "user" || record.kind === "assistant") && record.text && inWindow(record.at, scope.window) && words.test(record.text))
					matches.push({ source: record.kind, text: matchingExcerpt(record.text, words), at: record.at ? new Date(record.at).toISOString() : null });
			}
			if (matches.length) records.push({ ...loaded.session, matches });
			if (records.length >= scope.limit) break;
		}
		return this.view(records, "sessions");
	}

	async prompts(query: string | undefined, scope: ArchiveScope): Promise<ArchiveView<ArchivePrompt[]>> {
		const words = query === undefined ? undefined : wordQuery(query);
		const prompts = new Map<string, ArchivePrompt>();
		const history = HistoryStorage.open();
		const filter = { cwd: scope.cwd, window: scope.window };
		for (const entry of query === undefined ? history.getRecent(scope.limit, filter) : words ? history.searchWords(words, scope.limit, filter) : [])
			prompts.set(entry.prompt, { text: entry.prompt, at: new Date(entry.created_at * 1000).toISOString(),
				project: entry.cwd ?? null, session: entry.sessionId ?? null, uses: entry.useCount });
		for (const loaded of await this.queries.listCompleteConversations(scope, ["user"])) {
			if (!matchesArchiveScope(loaded.session, scope)) continue;
			for (const record of loaded.records) {
				if (record.kind !== "user" || !record.text || !inWindow(record.at, scope.window) || (query !== undefined && !words?.test(record.text))) continue;
				const at = new Date(record.at).toISOString();
				const previous = prompts.get(record.text);
				const current = { text: record.text, at, project: loaded.session.project, session: loaded.session.id, uses: Math.max(previous?.uses ?? 0, 1) };
				prompts.set(record.text, previous && previous.at > at ? previous : current);
			}
		}
		return this.view([...prompts.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, scope.limit), "prompts");
	}

	async session(id: string, limit: number): Promise<ArchiveView<ArchiveSessionDetail>> {
		const loaded = await this.readSession(await this.queries.resolveSession(id));
		const recaps = listSessionRecaps({ sessionIds: [loaded.session.id] }).reverse().map(row => ({
			text: row.recap, at: new Date(row.createdAt * 1000).toISOString(), session: row.sessionId, project: row.cwd,
		}));
		const prompts = loaded.records.filter(record => record.kind === "user" && record.text).slice(-limit).map(record => ({
			text: record.text!, at: new Date(record.at).toISOString(), session: loaded.session.id, project: loaded.session.project, uses: 1,
		}));
		const record = { ...loaded.session, parent: null, recaps, prompts };
		return { records: record, text: JSON.stringify(record) };
	}

	async messages(id: string, options: MessageOptions) {
		const file = await this.queries.resolveSession(id);
		const found = await this.transcripts.readMessages(file, options);
		return this.view(found.map(record => ({
			entry: record.entry ?? null, at: record.at ? new Date(record.at).toISOString() : null,
			kind: record.kind, text: record.text ?? null, tool: record.tool ?? null, callId: record.callId ?? null,
			args: record.args === undefined ? null : (JSON.parse(record.args) as Record<string, unknown>), isError: record.isError ?? null,
		})), "messages");
	}

	async transcript(id: string, options: {
		budget: number; detail: TranscriptDetailRequest; turns: number | readonly [number, number] | undefined;
		window: TimeWindow | undefined; signal?: AbortSignal;
	}) {
		const file = await this.queries.resolveSession(id);
		const loaded = await this.readSession(file, options.signal);
		const view = renderTranscriptRecords(loaded.records, { ...options, title: "Transcript" });
		return { text: view.text, records: { file: file.path, ...view } };
	}

	private async readSession(file: StoredSession, signal?: AbortSignal) {
		const loaded = await this.transcripts.readSession(file, signal);
		if (!loaded) throw new Error(`Not a readable stored session: ${file.path}`);
		const { info, messages, records } = loaded;
		const created = Number.isNaN(info.created.getTime()) ? file.mtime_ms : info.created.getTime();
		return {
			session: {
				id: info.id, file: file.path, project: info.cwd, title: file.title || info.title || info.firstMessage,
				created: new Date(created).toISOString(), modified: new Date(file.mtime_ms).toISOString(),
				messages, status: info.status ?? null, recap: listSessionRecaps({ sessionIds: [info.id], limit: 1 })[0]?.recap ?? null,
			},
			records,
		};
	}

	private view<T>(records: T[], label: string): ArchiveView<T[]> {
		return { records, text: listing(records, `No stored ${label}.`, `Stored ${label}:`, record => [JSON.stringify(record)]) };
	}
}
