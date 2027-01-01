import type { AgentDefinition } from "./types";
import { isReadOnlyAgent } from "./read-only-policy";
import { type CallerAtaskClaim, runAtaskTask, runInCallerClaim, type RunAtaskTaskOptions } from "./atask";
import { recordAtaskTaskRestore } from "./atask-restore";

export interface SessionConsultParams {
	readonly agent?: string;
	readonly sourceSession?: string;
	readonly isolated?: boolean;
	readonly tools?: readonly unknown[];
}
/**
 * A spawn of a read-only agent definition (scout, a historical seance consultation, or any agent whose declared
 * tools cannot write) is not an atask objective: it carries no ataskId, proof, or regression and creates none.
 * The grant comes from the definition's tools (see isReadOnlyAgent); a spawn adding custom tools keeps the
 * requirement because a custom tool can write, and writable or unknown definitions fail closed.
 */
export function isReadOnlySessionConsult(params: SessionConsultParams, agent?: AgentDefinition): boolean {
	return !params.tools?.length && agent !== undefined && agent.name === params.agent && isReadOnlyAgent(agent);
}
/** The exemption owns both durable restore recording and the atask lifecycle. */
export async function runTaskOrSessionConsult<T>(
	consult: boolean,
	options: RunAtaskTaskOptions,
	body: (assignment: string, workspace: string, taskId: string, workerSignal: AbortSignal) => Promise<T>,
	callerClaim?: CallerAtaskClaim,
): Promise<T | undefined> {
	if (consult) return body(options.task, options.cwd, "", options.signal ?? new AbortController().signal);
	// The caller's own claim owns this work: no objective is filed, so there is nothing to restore or verify here.
	if (callerClaim) return runInCallerClaim(options, callerClaim, body);
	await recordAtaskTaskRestore(options);
	return runAtaskTask(options, body);
}
