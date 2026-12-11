/**
 * Refuse a shell subprocess a mounted capability already covers (ZYS-13986).
 *
 * Cell code that reaches a shell through `Bun.spawn` / `Bun.spawnSync` /
 * `Bun.$`, `node:child_process`, or Python's `subprocess` / `os.system` /
 * `os.exec*` bypasses every shell rule the bash tool and the eval
 * `sh` bridge enforce. When a mounted capability covers the operation, the
 * caller throws and names that capability. A command no capability covers, and
 * every in-process call, passes through.
 */

// Keep in lockstep with `_SHELL_EXECUTABLES` / `_SHELL_CAPABILITIES` /
// `_shell_capability` in `py/runner.py`. The two kernels cannot share a module.
const SHELL_EXECUTABLES: Record<string, true> = {
	sh: true,
	bash: true,
	dash: true,
	zsh: true,
	ksh: true,
	ash: true,
	fish: true,
	csh: true,
	tcsh: true,
	cmd: true,
	"cmd.exe": true,
	powershell: true,
	"powershell.exe": true,
	pwsh: true,
	"pwsh.exe": true,
};

/** First token of a shell invocation, mapped to the capability that covers it. */
const SHELL_CAPABILITIES: Record<string, string> = {
	ssh: "ssh",
	scp: "ssh",
	sftp: "ssh",
	rsync: "ssh",
	git: "bash",
	gh: "bash",
	curl: "bash",
	wget: "bash",
};

/**
 * The mounted capability covering `command`, or undefined when none does.
 * `command` is an argv array, a command string, a `Bun.spawn` options object
 * (`{ cmd }`), or a `node:child_process` options object whose `shell` field
 * names the shell and whose command is the following argument.
 */
function commandTokens(command: unknown, options?: unknown): unknown[] {
	if (Array.isArray(command)) {
		if (shellOption(options) !== undefined) return [shellOption(options), ...command];
		return command;
	}
	if (typeof command === "string") {
		const shell = shellOption(options);
		if (shell !== undefined) return [shell, "-c", command];
		return command.split(/\s+/).filter(Boolean);
	}
	if (command !== null && typeof command === "object") {
		const record = command as { cmd?: unknown; shell?: unknown };
		if (Array.isArray(record.cmd)) return commandTokens(record.cmd, command);
		if (typeof record.cmd === "string") return commandTokens(record.cmd, command);
	}
	return [];
}

/** The shell a spawn options object's `shell` field names, if it names one. */
function shellOption(options: unknown): string | undefined {
	if (options === null || typeof options !== "object") return undefined;
	const shell = (options as { shell?: unknown }).shell;
	if (shell === true) return "sh";
	if (typeof shell === "string" && shell.length > 0) return shell;
	return undefined;
}

export function shellCapability(command: unknown, options?: unknown): string | undefined {
	const tokens = commandTokens(command, options);
	if (tokens.length === 0) return undefined;
	const head = String(tokens[0]).split(/[\\/]/).pop()?.toLowerCase() ?? "";
	if (SHELL_EXECUTABLES[head]) {
		for (const token of tokens.slice(1)) {
			const word = String(token).trim().toLowerCase();
			for (const [name, capability] of Object.entries(SHELL_CAPABILITIES)) {
				if (word === name || word.startsWith(`${name} `)) return capability;
			}
		}
		return "bash";
	}
	return SHELL_CAPABILITIES[head];
}

/** Throw naming the covering capability, or return when no capability covers it. */
export function refuseCoveredShell(command: unknown, options?: unknown): void {
	const capability = shellCapability(command, options);
	if (capability === undefined) return;
	throw new Error(
		`eval refuses a shell subprocess: this operation is covered by the mounted '${capability}' capability. Call that capability instead of spawning a shell.`,
	);
}
