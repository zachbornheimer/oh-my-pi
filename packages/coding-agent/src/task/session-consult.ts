import type { AgentDefinition } from "./types";
import { type CallerAtaskClaim, runAtaskTask, runInCallerClaim, type RunAtaskTaskOptions } from "./atask";
import { recordAtaskTaskRestore } from "./atask-restore";

export interface SessionConsultParams {
	readonly agent?: string;
	readonly sourceSession?: string;
	readonly isolated?: boolean;
	readonly tools?: readonly unknown[];
}
const CONSULT_TOOLS = new Set(["read", "find", "grep", "glob", "yield"]);
/** Historical read-only questions are not objectives; writable forks fail closed. */
export function isReadOnlySessionConsult(
	params: SessionConsultParams,
	agent?: Omit<AgentDefinition, "tools"> & { readonly tools?: readonly string[] },
): boolean {
	return (
		params.agent === "seance" &&
		!!params.sourceSession?.trim() &&
		params.isolated !== true &&
		!params.tools?.length &&
		agent?.name === "seance" &&
		agent.source === "bundled" &&
		!!agent.tools?.length &&
		agent.tools.includes("read") &&
		agent.tools.every(tool => CONSULT_TOOLS.has(tool)) &&
		(!agent.spawns || (Array.isArray(agent.spawns) && agent.spawns.length === 0))
	);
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
