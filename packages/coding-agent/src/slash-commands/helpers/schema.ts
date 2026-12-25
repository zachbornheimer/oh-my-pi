import { errorMessage } from "@oh-my-pi/pi-utils";
import { loadOutputSchema } from "../../cli/output-schema";
import type { AgentSession } from "../../session/agent-session";
import { runSchemaTurn, type SchemaTurnResult } from "../../session/schema-turn";

export const SCHEMA_USAGE = "Usage: /schema <schema-file | inline-json> <prompt>";

/** Index just past the JSON object that opens `text`, or -1 when it never closes. */
function jsonObjectEnd(text: string): number {
	let depth = 0;
	let inString = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inString) {
			if (char === "\\") index++;
			else if (char === '"') inString = false;
		} else if (char === '"') inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return index + 1;
	}
	return -1;
}

/** Split `/schema` arguments into the schema declaration (inline JSON or a, possibly quoted, path) and the prompt. */
export function splitSchemaArgs(args: string): { source: string; text: string } | undefined {
	const input = args.trim();
	let source: string;
	let rest: string;
	if (input.startsWith("{")) {
		const end = jsonObjectEnd(input);
		if (end === -1) return undefined;
		source = input.slice(0, end);
		rest = input.slice(end);
	} else {
		const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(input);
		if (!match) return undefined;
		source = match[1] ?? match[2] ?? match[3];
		rest = input.slice(match[0].length);
	}
	const text = rest.trim();
	return text ? { source, text } : undefined;
}

/** Check a `/schema` invocation before any model call; `run` performs the turn and never throws. */
export async function prepareSchemaCommand(
	args: string,
	session: AgentSession,
	cwd: string,
): Promise<{ error: string } | { run(): Promise<SchemaTurnResult> }> {
	const parts = splitSchemaArgs(args);
	if (!parts) return { error: SCHEMA_USAGE };
	if (session.isStreaming) return { error: "/schema: wait for the current turn to finish." };
	let schema: unknown;
	try {
		schema = await loadOutputSchema(parts.source, "/schema", cwd);
	} catch (error) {
		return { error: errorMessage(error) };
	}
	return {
		run: async () => {
			try {
				return await runSchemaTurn(session, schema, parts.text);
			} catch (error) {
				return { ok: false, error: errorMessage(error) };
			}
		},
	};
}
