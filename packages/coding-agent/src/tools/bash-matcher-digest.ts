/** Project local shell text for TTSR without interpreting a remote heredoc body as local code. */
const REMOTE_SHELLS = ["ssh", "autossh", "mosh"];
const PREFIX_OPTIONS: Record<string, readonly string[]> = {
	sudo: [
		"-u",
		"-g",
		"-h",
		"-p",
		"-r",
		"-t",
		"-C",
		"-D",
		"--user",
		"--group",
		"--host",
		"--prompt",
		"--role",
		"--type",
		"--close-from",
		"--chdir",
	],
	env: ["-u", "--unset", "-C", "--chdir"],
	nice: ["-n", "--adjustment"],
	timeout: ["-k", "--kill-after", "-s", "--signal"],
	nohup: [],
	setsid: [],
	exec: ["-a"],
};

function remoteCommand(words: readonly string[]): boolean {
	let i = 0;
	while (i < words.length) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) {
			i++;
			continue;
		}
		const name = words[i]!.slice(words[i]!.lastIndexOf("/") + 1);
		if (REMOTE_SHELLS.includes(name)) return true;
		if (!Object.hasOwn(PREFIX_OPTIONS, name)) return false;
		i++;
		while (i < words.length && words[i]!.startsWith("-")) {
			const option = words[i++]!;
			if (option === "--") break;
			if (PREFIX_OPTIONS[name]!.includes(option)) i++;
		}
		if (name === "timeout") i++; // duration, after timeout's options
	}
	return false;
}

/** Shell quote removal for a single word, also used for literal heredoc delimiters. */
function readWord(command: string, start: number): { value: string; end: number } {
	let value = "";
	let quote = "";
	let i = start;
	for (; i < command.length; i++) {
		const ch = command[i]!;
		if (quote === "'") {
			if (ch === "'") quote = "";
			else value += ch;
		} else if (ch === "\\" && (quote === "" || /[$`"\\\n]/.test(command[i + 1] ?? ""))) {
			if (i + 1 < command.length) {
				i++;
				if (command[i] !== "\n") value += command[i];
			}
		} else if (quote === '"') {
			if (ch === '"') quote = "";
			else value += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (/[\s;&|()<>]/.test(ch)) {
			break;
		} else {
			value += ch;
		}
	}
	return { value, end: i };
}

interface Heredoc {
	delimiter: string;
	stripTabs: boolean;
	owner: string[];
}

/**
 * Remove only body bytes owned by ssh/autossh/mosh. Keep opener and closing delimiter bytes.
 * All heredocs are consumed as opaque data, including local bodies, so syntax inside them cannot
 * acquire a different owner. Unterminated remote bodies extend to EOF, including streamed input.
 */
export function bashMatcherDigest(command: string): string {
	if (!command.includes("<<")) return command;
	let words: string[] = [];
	let pending: Heredoc[] = [];
	const pieces: string[] = [];
	let retained = 0;
	let i = 0;
	while (i < command.length) {
		const ch = command[i]!;
		if (ch === "\\" && command[i + 1] === "\n") {
			i += 2;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "#") {
			const newline = command.indexOf("\n", i);
			i = newline < 0 ? command.length : newline;
			continue;
		}
		if (ch === "\n") {
			i++;
			for (const heredoc of pending) {
				const bodyStart = i;
				let bodyEnd = command.length;
				while (i < command.length) {
					const newline = command.indexOf("\n", i);
					const end = newline < 0 ? command.length : newline;
					let delimiterStart = i;
					if (heredoc.stripTabs) while (command[delimiterStart] === "\t") delimiterStart++;
					if (command.slice(delimiterStart, end) === heredoc.delimiter) {
						bodyEnd = i;
						i = newline < 0 ? end : end + 1;
						break;
					}
					i = newline < 0 ? end : end + 1;
				}
				if (bodyEnd > bodyStart && remoteCommand(heredoc.owner)) {
					pieces.push(command.slice(retained, bodyStart));
					retained = bodyEnd;
				}
			}
			pending = [];
			words = [];
			continue;
		}
		if (";&|()".includes(ch)) {
			words = [];
			i++;
			continue;
		}
		if (ch === "<" || ch === ">") {
			if (command.startsWith("<<", i) && !command.startsWith("<<<", i)) {
				i += 2;
				const stripTabs = command[i] === "-";
				if (stripTabs) i++;
				while (command[i] === " " || command[i] === "\t") i++;
				const start = i;
				const word = readWord(command, i);
				i = word.end;
				if (i > start) pending.push({ delimiter: word.value, stripTabs, owner: words });
			} else {
				// A normal redirection (or here-string) has an operand, not a command word.
				while (command[i] === "<" || command[i] === ">" || command[i] === "&" || command[i] === "|") i++;
				while (command[i] === " " || command[i] === "\t") i++;
				i = readWord(command, i).end;
			}
			continue;
		}
		const start = i;
		const word = readWord(command, i);
		i = word.end;
		// An unquoted fd number before a redirection is syntax, not the command name.
		if (!(/^\d+$/.test(command.slice(start, i)) && (command[i] === "<" || command[i] === ">"))) {
			words.push(word.value);
		}
	}
	if (pieces.length === 0) return command;
	pieces.push(command.slice(retained));
	return pieces.join("");
}
