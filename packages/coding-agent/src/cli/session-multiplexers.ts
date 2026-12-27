/**
 * Where `omp sessions` opens each picked session: one tab or window per session in the multiplexer omp
 * runs inside. Built in: herdr and Tern (driven through their CLIs), tmux, zellij and screen (command
 * templates). `sessions.multiplexers` adds more, or replaces a built-in of the same name, as templates.
 */
import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { quotePosixArgument, quotePosixArgv } from "../utils/shell-quote";
import { type MultiplexerDefinition, parseMultiplexerDefinition } from "./sessions-settings";

type Env = Readonly<Record<string, string | undefined>>;

/** What a launched session needs to know about itself. */
export interface SessionLaunchInput {
	readonly id: string;
	readonly cwd: string;
	readonly title: string;
}

interface LaunchContext {
	readonly session: SessionLaunchInput;
	/** Short single-line tab title. */
	readonly name: string;
	/** Shell command line that resumes the session in its folder. */
	readonly resume: string;
	/** The omp argv resuming the session. */
	readonly argv: readonly string[];
}

export interface Multiplexer {
	readonly name: string;
	readonly source: "builtin" | "config";
	/** Whether the environment says omp runs inside this multiplexer. */
	detect(env: Env): boolean;
	launch(context: LaunchContext): Promise<void>;
}

const NAME_LIMIT = 40;

function tabName(session: SessionLaunchInput): string {
	const name = session.title.replace(/\s+/g, " ").trim().slice(0, NAME_LIMIT).trim();
	return name || session.id.slice(0, 8);
}

function launchContext(session: SessionLaunchInput, ompArgv: readonly string[]): LaunchContext {
	const argv = [...ompArgv, "--resume", session.id];
	const cd = session.cwd ? `cd ${quotePosixArgument(session.cwd)} && ` : "";
	return { session, name: tabName(session), argv, resume: `${cd}exec ${quotePosixArgv(argv)}` };
}

/**
 * Replace `{cwd} {id} {title} {name} {resume} {argv}` in a command template with shell-quoted values
 * (`{resume}` is one quoted word holding a whole command line, `{argv}` the quoted words of the omp command).
 * Unknown `{...}` text is left alone.
 */
export function expandTemplate(template: string, context: LaunchContext): string {
	const values: Record<string, string> = {
		cwd: quotePosixArgument(context.session.cwd || process.cwd()),
		id: quotePosixArgument(context.session.id),
		title: quotePosixArgument(context.session.title),
		name: quotePosixArgument(context.name),
		resume: quotePosixArgument(context.resume),
		argv: quotePosixArgv(context.argv),
	};
	return template.replace(/\{(cwd|id|title|name|resume|argv)\}/g, (_match, key: string) => values[key]!);
}

/** Run a program to completion, returning stdout; a non-zero exit throws with its output. */
async function exec(argv: readonly string[]): Promise<string> {
	const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`${argv[0]} exited with ${code}: ${(stderr || stdout).trim()}`);
	return stdout;
}

function parseJson(text: string, what: string): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
	} catch {}
	throw new Error(`${what} did not print JSON: ${text.trim().slice(0, 200)}`);
}

function templateMultiplexer(
	name: string,
	definition: MultiplexerDefinition,
	source: Multiplexer["source"],
): Multiplexer {
	return {
		name,
		source,
		detect: env => definition.detect.some(key => Boolean(env[key]?.trim())),
		launch: async context => {
			await exec(["sh", "-c", expandTemplate(definition.command, context)]);
		},
	};
}

const herdr: Multiplexer = {
	name: "herdr",
	source: "builtin",
	detect: env => hasMultiplexerSession("herdr", env),
	launch: async ({ session, name, resume }) => {
		const bin = process.env.HERDR_BIN_PATH?.trim() || "herdr";
		const created = parseJson(
			await exec([bin, "tab", "create", "--cwd", session.cwd || process.cwd(), "--label", name, "--no-focus"]),
			"herdr tab create",
		);
		const result = created.result as { root_pane?: string | { pane_id?: string } } | undefined;
		const root = result?.root_pane;
		const pane = typeof root === "string" ? root : root?.pane_id;
		if (!pane) throw new Error("herdr tab create returned no root pane id");
		await exec([bin, "pane", "run", pane, resume]);
	},
};

const tern: Multiplexer = {
	name: "tern",
	source: "builtin",
	detect: env => hasMultiplexerSession("tern", env),
	launch: async ({ session, name, resume }) => {
		const created = parseJson(
			await exec(["tern", "new", "tab", "--cwd", session.cwd || process.cwd(), "--json"]),
			"tern new tab",
		);
		const block = created.block;
		if (typeof block !== "number" && typeof block !== "string") throw new Error("tern new tab returned no block id");
		await exec(["tern", "rename", String(block), name, "--json"]);
		// One quoted word after `--`: tern joins argv without re-quoting.
		await exec(["tern", "run", String(block), "--", resume]);
	},
};

const BUILTIN_TEMPLATES: Readonly<Record<string, MultiplexerDefinition>> = {
	tmux: { command: "tmux new-window -c {cwd} -n {name} {resume}", detect: ["TMUX"] },
	zellij: { command: "zellij run --cwd {cwd} --name {name} -- sh -c {resume}", detect: ["ZELLIJ"] },
	screen: { command: "screen -X screen -t {name} sh -c {resume}", detect: ["STY"] },
};

/**
 * Every multiplexer in detection order: those from `sessions.multiplexers` first (they may replace a built-in
 * of the same name), then herdr, tmux, screen, zellij and tern, the order the terminal driver detects them in.
 */
export function availableMultiplexers(config: Readonly<Record<string, unknown>>): Multiplexer[] {
	const configured = Object.entries(config).map(([name, raw]) =>
		templateMultiplexer(name, parseMultiplexerDefinition(name, raw), "config"),
	);
	const builtins: Multiplexer[] = [
		herdr,
		...Object.entries(BUILTIN_TEMPLATES)
			.filter(([name]) => name === "tmux")
			.map(([name, def]) => templateMultiplexer(name, def, "builtin")),
		...Object.entries(BUILTIN_TEMPLATES)
			.filter(([name]) => name === "screen" || name === "zellij")
			.map(([name, def]) => templateMultiplexer(name, def, "builtin")),
		tern,
	];
	return [...configured, ...builtins.filter(builtin => !(builtin.name in config))];
}

/**
 * The multiplexer to use: `preferred` by name (throws when unknown), else the first one the environment is
 * inside of, else undefined.
 */
export function chooseMultiplexer(
	multiplexers: readonly Multiplexer[],
	env: Env,
	preferred?: string,
): Multiplexer | undefined {
	if (preferred) {
		const named = multiplexers.find(multiplexer => multiplexer.name === preferred);
		if (!named) {
			throw new Error(
				`Unknown multiplexer "${preferred}". Available: ${multiplexers.map(multiplexer => multiplexer.name).join(", ")}. ` +
					"Define more under sessions.multiplexers.",
			);
		}
		return named;
	}
	return multiplexers.find(multiplexer => multiplexer.detect(env));
}

/** Open each session in `multiplexer`, one after another; a failure is recorded and the rest still open. */
export async function openSessions(
	multiplexer: Multiplexer,
	sessions: readonly SessionLaunchInput[],
	ompArgv: readonly string[],
): Promise<{ opened: SessionLaunchInput[]; failed: { session: SessionLaunchInput; error: string }[] }> {
	const opened: SessionLaunchInput[] = [];
	const failed: { session: SessionLaunchInput; error: string }[] = [];
	for (const session of sessions) {
		try {
			await multiplexer.launch(launchContext(session, ompArgv));
			opened.push(session);
		} catch (error) {
			failed.push({ session, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { opened, failed };
}

/** The shell line that resumes `session` in its folder (printed when no multiplexer can open it). */
export function resumeCommandLine(session: SessionLaunchInput, ompArgv: readonly string[]): string {
	return launchContext(session, ompArgv).resume;
}
