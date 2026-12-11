/**
 * Refuse a shell subprocess a mounted capability already covers (ZYS-13986).
 *
 * Cell code that reaches a shell through `Bun.spawn`, `child_process` or
 * Python's `subprocess` bypasses every shell rule the bash tool and the eval
 * `sh` bridge enforce. When a mounted capability covers the operation, the
 * caller throws and names that capability. A command no capability covers, and
 * every in-process call, passes through.
 */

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
 * `command` is an argv array or a single command string.
 */
function commandTokens(command: unknown): unknown[] {
	if (Array.isArray(command)) return command;
	if (typeof command === "string") return command.split(/\s+/).filter(Boolean);
	const cmd = (command as { cmd?: unknown } | null | undefined)?.cmd;
	return Array.isArray(cmd) ? cmd : [];
}

export function shellCapability(command: unknown): string | undefined {
	const tokens = commandTokens(command);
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
export function refuseCoveredShell(command: unknown): void {
	const capability = shellCapability(command);
	if (capability === undefined) return;
	throw new Error(
		`eval refuses a shell subprocess: this operation is covered by the mounted '${capability}' capability. Call that capability instead of spawning a shell.`,
	);
}
