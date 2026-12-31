/**
 * `--inject`: report a one-shot delivery of a `--resume` launch's prompt to live
 * session-family peers, or tell the caller to open a normal resume.
 */
import { deliverSessionInject, type SessionInjectFact } from "./inject.owner";

export interface InjectRequest {
	/** The `--resume` value: a session id, id prefix, or transcript path. */
	selector: string;
	sessionDir?: string;
	/** The prompt, asked for only once something is there to receive it. */
	body: () => Promise<string>;
}

/** Who an injected prompt speaks as: the user only when a person typed the command, never an agent's shell. */
export function injectAttribution(env: NodeJS.ProcessEnv, stdinIsTTY: boolean): "user" | "agent" {
	return stdinIsTTY && !env.OMPCODE && !env.CLAUDECODE ? "user" : "agent";
}

/**
 * Deliver the prompt to every live instance running the named session or a copy.
 *
 * Returns the process exit code, or undefined when no process runs it, so the
 * caller opens it as a normal `--resume`.
 */
export async function injectIntoRunningSession(request: InjectRequest): Promise<number | undefined> {
	const fact = await deliverSessionInject({
		selector: request.selector,
		sessionDir: request.sessionDir,
		body: request.body,
		attribution: injectAttribution(process.env, process.stdin.isTTY === true),
		onHeldOffMesh: warnHeldOffMesh,
	});
	return reportSessionInject(fact);
}

function warnHeldOffMesh(ids: readonly string[]): void {
	for (const id of ids) {
		process.stderr.write(
			`--inject: session ${id} is running but not on the agent mesh; restart it or turn on task.crossInstance.\n`,
		);
	}
}

function reportSessionInject(fact: SessionInjectFact): number | undefined {
	switch (fact.kind) {
		case "resume":
			return undefined;
		case "ambiguous":
			process.stderr.write(
				`--inject: "${fact.selector}" matches several running sessions: ${fact.sessionIds.join(", ")}\n`,
			);
			return 1;
		case "reported":
			for (const receipt of fact.receipts) {
				if (receipt.error) process.stderr.write(`--inject: pid ${receipt.pid}: ${receipt.error}\n`);
				else process.stdout.write(`Injected into session ${receipt.sessionId} (pid ${receipt.pid}).\n`);
			}
			return fact.missing.length > 0 || fact.receipts.some(receipt => receipt.error) ? 1 : 0;
	}
}
