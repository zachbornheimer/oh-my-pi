/**
 * What a hibernating process writes to the session so the next one can answer its unfinished tool calls,
 * and how that next process reads it back.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isEvalStateContext } from "../eval/state";
import type { SessionEntry } from "./session-entries";

/** A tool call whose job a hibernating process left running; resume waits for that job and answers the call. */
export const PARKED_TOOL_CALL_CUSTOM_TYPE = "parked_tool_call";

/** Marks a parked batch with no unanswered calls as taken, so a later start does not resume it twice. */
export const PARKED_TOOL_CALL_RESUMED_CUSTOM_TYPE = "parked_tool_call_resumed";

/** A detached bash job recorded before exit so the next process re-registers it under the same id. */
export interface ParkedBashJobRecord {
	jobId: string;
	toolCallId: string;
	jobDir: string;
	command: string;
	deadlineMs?: number;
	/** The call started in the session shell and applies its final cwd/exports back when it settles. */
	writeBack?: boolean;
	stateDir?: string;
}

/** One unanswered tool call of the last assistant message that survives the process exit. */
export interface ParkedCallRecord {
	toolCallId: string;
	toolName: string;
	/** Detached jobs this call waits on: its own, or the running jobs a `wait` watches. */
	jobIds: string[];
	/** The call's arguments, so a `wait` call can run again after resume. */
	args?: Record<string, unknown>;
}

export interface ParkedToolCallData {
	/** The job directory name handed to the terminal holder as its key. */
	toolCallId: string;
	jobDir: string;
	calls?: ParkedCallRecord[];
	jobs?: ParkedBashJobRecord[];
	/** IRC records queued when the session parked: replayed to the model after resume. */
	pendingIrc?: AgentMessage[];
}

/** An unanswered call of the last assistant message, as resume needs to run it again. */
export interface TrailingParkedCall {
	toolCallId: string;
	toolName: string;
	args?: Record<string, unknown>;
}

export interface TrailingParkedBatch {
	/** Unanswered calls of the last assistant message, in call order. */
	calls: TrailingParkedCall[];
	/** The PARKED records covering those calls. */
	handoffs: ParkedToolCallData[];
}

/**
 * The unanswered calls of the branch's last assistant message, when every one of them was handed to
 * detached work and recorded in a PARKED entry. Undefined once every call is answered or none is handed off.
 */
export function trailingParkedBatch(entries: readonly SessionEntry[]): TrailingParkedBatch | undefined {
	const handoffs: ParkedToolCallData[] = [];
	const answered = new Set<string>();
	let assistantCalls: TrailingParkedCall[] | undefined;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return undefined;
		if (entry.type === "custom" && entry.customType === PARKED_TOOL_CALL_RESUMED_CUSTOM_TYPE) {
			// Handoffs newer than this marker are the only candidates; older ones were already taken.
			break;
		}
		if (entry.type === "custom" && entry.customType === PARKED_TOOL_CALL_CUSTOM_TYPE && isRecord(entry.data)) {
			const { toolCallId, jobDir } = entry.data;
			if (typeof toolCallId === "string" && typeof jobDir === "string") {
				handoffs.push(entry.data as unknown as ParkedToolCallData);
			}
			continue;
		}
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "bashExecution" || message.role === "pythonExecution" || isEvalStateContext(message)) {
			continue;
		}
		if (message.role === "toolResult") {
			if (typeof message.toolCallId === "string") answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") continue;
		const calls: TrailingParkedCall[] = [];
		for (const part of message.content) {
			if (part.type !== "toolCall" || !part.id || !part.name) continue;
			const args =
				"arguments" in part && isRecord(part.arguments) ? (part.arguments as Record<string, unknown>) : undefined;
			calls.push({ toolCallId: part.id, toolName: part.name, ...(args ? { args } : {}) });
		}
		if (calls.length > 0) assistantCalls = calls;
		break;
	}
	const jobsOnly = handoffs.some(handoff => (handoff.jobs?.length ?? 0) > 0);
	if (!assistantCalls) {
		// A handoff newer than the last reply owns its jobs whatever that reply's stop reason is: the
		// reply may have ended normally or been aborted with Esc while the job kept running.
		return jobsOnly ? { calls: [], handoffs } : undefined;
	}
	const pending = assistantCalls.filter(call => !answered.has(call.toolCallId));
	if (pending.length === 0) {
		const unansweredHandoff = handoffs.some(
			handoff => (handoff.jobs?.length ?? 0) > 0 && (handoff.calls?.length ?? 0) === 0,
		);
		return unansweredHandoff ? { calls: [], handoffs } : undefined;
	}
	const covered = pending.every(call =>
		handoffs.some(
			handoff =>
				handoff.calls?.some(record => record.toolCallId === call.toolCallId) ||
				handoff.toolCallId === call.toolCallId,
		),
	);
	if (!covered) return undefined;
	return { calls: pending, handoffs };
}

/** Whether a parked handoff covers any call of the branch's unfinished last batch. */
export function hasParkedToolCalls(entries: readonly SessionEntry[]): boolean {
	return trailingParkedBatch(entries) !== undefined;
}
