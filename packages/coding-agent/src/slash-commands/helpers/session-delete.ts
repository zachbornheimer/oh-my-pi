import { errorMessage } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import type { SessionManager } from "../../session/session-manager";

/** A `/session delete` outcome: the sentence to print, or the reason it did not delete. */
export type SessionDeleteOutcome = { kind: "deleted"; message: string } | { kind: "error"; message: string };

/**
 * `/session delete`: start a fresh session (`drop` deletes the old file and
 * keeps the successor lazy, so deleting never leaves an empty session behind)
 * and report the file removed. Every failure is a sentence for the host, never
 * a retry; the file delete is reported because `drop` only logs its own.
 */
export async function deleteCurrentSession(
	session: AgentSession,
	sessionManager: SessionManager,
): Promise<SessionDeleteOutcome> {
	if (session.isStreaming) return { kind: "error", message: "Cannot delete the session while streaming." };
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) return { kind: "error", message: "No session file to delete (in-memory session)." };
	try {
		if (!(await session.newSession({ drop: true }))) return { kind: "error", message: "Session deletion cancelled." };
	} catch (err) {
		return { kind: "error", message: `Failed to start a new session: ${errorMessage(err)}` };
	}
	try {
		await sessionManager.dropSession(sessionFile);
	} catch (err) {
		return {
			kind: "error",
			message: `Started new session ${session.sessionId}, but failed to delete ${sessionFile}: ${errorMessage(err)}`,
		};
	}
	return {
		kind: "deleted",
		message: `Session deleted: ${sessionFile}. New session: ${session.sessionId} (${session.sessionFile}).`,
	};
}
