import { errorMessage } from "@oh-my-pi/pi-utils";
import { buildOutputValidator } from "../tools/output-schema-validator";
import { resolveToCwd } from "../tools/path-utils";
import type { Args } from "./args";
import { CliUsageError } from "./usage-error";

/** Exit status of an `--output-schema` run that ended without a valid result. */
export const OUTPUT_SCHEMA_NO_RESULT_EXIT_CODE = 4;

export const OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA = "--output-schema-mode requires --output-schema.";

/**
 * The `--output-schema` declaration (JTD or JSON Schema) of a launch, or undefined without the flag. A
 * value starting with `{` is inline JSON; anything else is a file path. Print mode delivers the result,
 * so interactive and protocol launches are usage errors, as are a schema that cannot be read or built
 * and one that constrains nothing.
 */
export async function resolveOutputSchema(args: Args, interactive: boolean, protocolMode: boolean): Promise<unknown> {
	if (args.outputSchema === undefined) {
		if (args.outputSchemaMode !== undefined) {
			throw new CliUsageError(OUTPUT_SCHEMA_MODE_REQUIRES_SCHEMA);
		}
		return undefined;
	}
	if (interactive || protocolMode) {
		throw new CliUsageError(
			"--output-schema requires a headless run (--print or --mode text|json); the TUI uses /schema.",
		);
	}
	return loadOutputSchema(args.outputSchema, "--output-schema");
}

/**
 * Read and check one schema declaration (JTD or JSON Schema): inline JSON when it starts with `{`, else a
 * file path, resolved against `cwd` when given. `label` names the flag or command in the error.
 */
export async function loadOutputSchema(source: string, label: string, cwd?: string): Promise<unknown> {
	const value = source.trim();
	let text = value;
	if (!value.startsWith("{")) {
		try {
			text = await Bun.file(cwd === undefined ? value : resolveToCwd(value, cwd)).text();
		} catch (error) {
			throw new CliUsageError(`${label}: cannot read ${value}: ${errorMessage(error)}`);
		}
	}
	let schema: unknown;
	try {
		schema = JSON.parse(text);
	} catch (error) {
		throw new CliUsageError(`${label}: invalid JSON: ${errorMessage(error)}`);
	}
	const { validator, error } = buildOutputValidator(schema);
	if (error) throw new CliUsageError(`${label}: invalid output schema: ${error}`);
	if (!validator) throw new CliUsageError(`${label}: the schema does not constrain the result.`);
	return schema;
}
