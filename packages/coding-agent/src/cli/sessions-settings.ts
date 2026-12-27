/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

/** A multiplexer `omp sessions` opens sessions in: a shell command template run once per session. */
export interface MultiplexerDefinition {
	/** Shell command; `{cwd} {id} {title} {name} {resume} {argv}` are replaced with shell-quoted values. */
	readonly command: string;
	/** Environment variables of which any one being set means omp runs inside this multiplexer. */
	readonly detect: readonly string[];
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Parse one `sessions.multiplexers` entry (`name: "command"` or `name: { command, detect }`), throwing on a bad shape. */
export function parseMultiplexerDefinition(name: string, raw: unknown): MultiplexerDefinition {
	if (!NAME_PATTERN.test(name)) {
		throw new Error(`sessions.multiplexers: "${name}" is not a valid name (letters, digits, ".", "_", "-")`);
	}
	if (typeof raw === "string") return { command: requireCommand(name, raw), detect: [] };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(`sessions.multiplexers.${name} must be a command string or { command, detect }`);
	}
	const { command, detect } = raw as { command?: unknown; detect?: unknown };
	const detectKeys = detect === undefined ? [] : typeof detect === "string" ? [detect] : detect;
	if (!Array.isArray(detectKeys) || detectKeys.some(key => typeof key !== "string" || key.trim() === "")) {
		throw new Error(`sessions.multiplexers.${name}.detect must be an environment variable name or a list of them`);
	}
	return { command: requireCommand(name, command), detect: detectKeys.map(key => (key as string).trim()) };
}

function requireCommand(name: string, command: unknown): string {
	if (typeof command !== "string" || command.trim() === "") {
		throw new Error(`sessions.multiplexers.${name}.command must be a non-empty string`);
	}
	return command;
}

const NO_MULTIPLEXERS: Readonly<Record<string, unknown>> = {};

/** Multiplexer `omp sessions` opens sessions in, instead of detecting the one omp runs inside. */
export const cfgSessionsMultiplexer = register({ id: "sessions.multiplexer", type: "string", default: undefined });

/**
 * Multiplexers added to (or overriding) the built-in `herdr`, `tern`, `tmux`, `zellij` and `screen`, by name.
 * `wezterm: "wezterm cli spawn --cwd {cwd} -- {argv}"`, or `{ command, detect: [ENV_VAR, ...] }` to also
 * pick it automatically while one of those variables is set.
 */
export const cfgSessionsMultiplexers = register({
	id: "sessions.multiplexers",
	type: "record",
	default: NO_MULTIPLEXERS,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("sessions.multiplexers must be a mapping");
		for (const [name, value] of Object.entries(raw)) parseMultiplexerDefinition(name, value);
	},
});
