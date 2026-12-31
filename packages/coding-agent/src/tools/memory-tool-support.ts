/** Backend plumbing shared by the long-term memory tools (retain, recall, reflect, memory_edit). */
import { logger, toError } from "@oh-my-pi/pi-utils";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import type { HindsightSessionState } from "../hindsight/state";
import { resolveMemoryBackend } from "../memory-backend/resolve";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiBankTarget, MnemopiSessionState } from "../mnemopi/state";
import { isLocalAgentSession } from "../session/agent-session-handle";
import type { ToolSession } from "./registry";

/** Whether the session's memory backend serves retain/recall/reflect: Mnemopi, or a configured Hindsight. */
export function hasRecallBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
}

/** Whether the session has `retain` and `recall`: the archive, which has no `reflect`, or a {@link hasRecallBackend}. */
export function hasRetainRecallBackend(session: ToolSession): boolean {
	return cfgMemoryBackend.get(session.settings) === "archive" || hasRecallBackend(session);
}

/** The archive backend and the context its `search` and `save` take; the live session supplies its embedder. */
export async function openArchiveMemory(session: ToolSession) {
	const agentSession = session.getAgentSession?.();
	return {
		backend: await resolveMemoryBackend(session.settings),
		context: {
			agentDir: session.settings.getAgentDir(),
			cwd: session.cwd,
			session: agentSession && isLocalAgentSession(agentSession) ? agentSession : undefined,
		},
	};
}

/** The error for a `retain` batch that stopped at `index`: why, what was kept, and what was never tried. */
export function partialRetainError(
	store: string,
	index: number,
	count: number,
	storedIds: readonly string[],
	error: unknown,
): Error {
	const reason = error instanceof Error ? error.message : String(error);
	const kept =
		storedIds.length === 0
			? "Nothing was stored."
			: `Stored before the failure and kept: ${storedIds.map((id, i) => `item ${i + 1} (id ${id})`).join(", ")}.`;
	const untried = index + 1 < count ? " Later items were not attempted." : "";
	return new Error(`${store} did not store item ${index + 1} of ${count}: ${reason}. ${kept}${untried}`, {
		cause: error,
	});
}

/** The session's Mnemopi state, or the error a tool reports when it is missing. */
export function requireMnemopi(session: ToolSession): MnemopiSessionState {
	const state = session.getMnemopiSessionState?.();
	if (!state) throw new Error("Mnemopi backend is not initialised for this session.");
	return state;
}

/** The session's Hindsight state, or the error a tool reports when it is missing. */
export function requireHindsight(session: ToolSession): HindsightSessionState {
	const state = session.getHindsightSessionState?.();
	if (!state) throw new Error("Hindsight backend is not initialised for this session.");
	return state;
}

/** Runs a backend call, logging `<op> failed` with `fields` and rethrowing as an Error when it fails. */
export async function logFailure<T>(op: string, fields: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		logger.warn(`${op} failed`, { ...fields, error: String(err) });
		throw toError(err);
	}
}

/** Stores `content` from the `tool` tool as an extracted Mnemopi bank fact in `target` (the scoped bank when omitted). */
export function rememberToolFact(
	state: MnemopiSessionState,
	content: string,
	fact: { tool: "retain" | "autolearn_learn"; importance: number; context: string | undefined },
	target: MnemopiBankTarget | undefined,
): string {
	return state.rememberScoped(
		content,
		{
			source: `coding-agent-${fact.tool}`,
			importance: fact.importance,
			metadata: {
				session_id: state.sessionId,
				cwd: state.session.sessionManager.getCwd(),
				context: fact.context ?? null,
				tool: fact.tool,
			},
			scope: "bank",
			extract: true,
			extractEntities: true,
			veracity: "tool",
			memoryType: "fact",
		},
		target,
	);
}
