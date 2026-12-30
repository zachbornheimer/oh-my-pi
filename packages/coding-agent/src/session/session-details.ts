import { sanitizeText } from "@oh-my-pi/pi-utils";
import { visitEntriesFromFile } from "./session-loader";
import { readSessionInfo, sessionDisplayName, type SessionInfo } from "./session-listing";
import type { SessionStorage } from "./session-storage";
import { resolveSessionStorage } from "./session-storage-env";

/** What `omp --resume <id> --details` reports about one saved session. */
export interface SessionDetails {
	name: string;
	/** Explicit or generated title; unset when the session has none and `name` is the first prompt. */
	title?: string;
	id: string;
	path: string;
	cwd: string;
	created: Date;
	modified: Date;
	sizeBytes: number;
	status: string;
	model?: string;
	parentSessionPath?: string;
	forkTrigger?: string;
	firstPrompt?: string;
	lastPrompt?: string;
	lastReply?: string;
	counts: { user: number; assistant: number; toolResults: number; compactions: number };
	/** The mode the session was last in (`plan`, `goal`, ...); unset when it never entered one or left it. */
	mode?: string;
	/** The newest goal the session recorded, with the status it ended in. */
	goal?: {
		objective: string;
		status?: string;
		tokenBudget?: number;
		tokensUsed?: number;
		timeUsedSeconds?: number;
	};
}

interface GoalRecord {
	objective?: unknown;
	status?: unknown;
	tokenBudget?: unknown;
	tokensUsed?: unknown;
	timeUsedSeconds?: unknown;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Reads the transcript at `info.path` once and gathers its counts, last mode and newest goal. */
export async function readSessionDetails(info: SessionInfo, storage: SessionStorage): Promise<SessionDetails> {
	const counts = { user: 0, assistant: 0, toolResults: 0, compactions: 0 };
	let mode: string | undefined;
	let goal: SessionDetails["goal"];
	await visitEntriesFromFile(
		info.path,
		entry => {
			switch (entry.type) {
				case "message": {
					const role = entry.message.role;
					if (role === "user") counts.user++;
					else if (role === "assistant") counts.assistant++;
					else if (role === "toolResult") counts.toolResults++;
					break;
				}
				case "compaction":
					counts.compactions++;
					break;
				case "mode_change": {
					mode = entry.mode === "none" ? undefined : entry.mode;
					const record = entry.data?.goal as GoalRecord | undefined;
					if (record && typeof record.objective === "string") {
						goal = {
							objective: record.objective,
							status: typeof record.status === "string" ? record.status : undefined,
							tokenBudget: num(record.tokenBudget),
							tokensUsed: num(record.tokensUsed),
							timeUsedSeconds: num(record.timeUsedSeconds),
						};
					}
					break;
				}
			}
		},
		storage,
	);
	const hasFirst = info.firstMessage && info.firstMessage !== "(no messages)";
	return {
		name: sessionDisplayName(info),
		title: info.title,
		id: info.id,
		path: info.path,
		cwd: info.cwd,
		created: info.created,
		modified: info.modified,
		sizeBytes: info.size,
		status: info.status ?? "unknown",
		model: info.model,
		parentSessionPath: info.parentSessionPath,
		forkTrigger: info.forkTrigger,
		firstPrompt: hasFirst ? info.firstMessage : undefined,
		lastPrompt: info.lastPrompt,
		lastReply: info.lastReply,
		counts,
		mode,
		goal,
	};
}

/** Loads the header-level info for the session file at `sessionPath` and reads its details. */
export async function readSessionDetailsFromPath(sessionPath: string): Promise<SessionDetails | undefined> {
	const storage = await resolveSessionStorage();
	const info = await readSessionInfo(sessionPath, storage);
	return info ? readSessionDetails(info, storage) : undefined;
}

function duration(seconds: number): string {
	const total = Math.round(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return [h ? `${h}h` : "", h || m ? `${m}m` : "", `${s}s`].filter(Boolean).join(" ");
}

const STATUS_MEANING: Record<string, string> = {
	complete: "complete (the agent finished its last turn and handed control back)",
	interrupted: "interrupted (work was cut off mid-turn)",
	aborted: "aborted (the last turn was cancelled)",
	error: "error (the last turn ended in an error)",
	pending: "pending (the last prompt has no reply yet)",
	unknown: "unknown",
};

/** Plain-text report: one `label: value` line per fact, then the goal and the last exchange. */
export function formatSessionDetails(details: SessionDetails): string {
	const lines: string[] = [];
	const row = (label: string, value: string | undefined) => {
		// Transcript text is printed to a terminal: its escape sequences must not run there.
		if (value) lines.push(`${`${label}:`.padEnd(12)}${sanitizeText(value)}`);
	};
	row("Name", details.name);
	row("Id", details.id);
	row("Directory", details.cwd || "(not recorded)");
	row("File", details.path);
	row("Created", details.created.toISOString());
	row("Modified", details.modified.toISOString());
	row("Model", details.model);
	row("Mode", details.mode);
	row("Parent", details.parentSessionPath);
	row("Forked by", details.forkTrigger);
	const { user, assistant, toolResults, compactions } = details.counts;
	row(
		"Activity",
		`${user} prompts, ${assistant} replies, ${toolResults} tool results, ${compactions} compactions, ${Math.ceil(details.sizeBytes / 1024)} KiB`,
	);
	row("End state", STATUS_MEANING[details.status] ?? details.status);
	if (details.goal) {
		const g = details.goal;
		const usage = [
			g.tokensUsed !== undefined
				? `${g.tokensUsed} tokens${g.tokenBudget !== undefined ? ` of ${g.tokenBudget}` : ""}`
				: undefined,
			g.timeUsedSeconds !== undefined ? duration(g.timeUsedSeconds) : undefined,
		].filter(Boolean);
		lines.push("");
		row("Goal", g.objective);
		row("Goal state", [g.status, ...usage].filter(Boolean).join(", "));
	}
	if (details.firstPrompt || details.lastPrompt || details.lastReply) lines.push("");
	row("First", details.firstPrompt);
	row("Last asked", details.lastPrompt);
	row("Last reply", details.lastReply);
	return `${lines.join("\n")}\n`;
}
