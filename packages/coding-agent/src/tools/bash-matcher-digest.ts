/**
 * The text TTSR matches a `tool:bash` rule against (ZYS-13460).
 *
 * A bash rule matches one string, and that string is the whole `command` argument. A heredoc body
 * whose opener's command is a remote shell (`ssh host 'bash -s' <<'REMOTE'`) runs on the remote
 * host, not here, so judging it as local text fires rules (`no-bash-file-edits`, sleep refusals)
 * on a command this machine never executes. The digest is the command with each such body removed.
 *
 * Everything else is returned byte-identical. A heredoc whose opener is a local command stays, a
 * `<<` inside a quoted string is not an opener, and `ssh host 'cat > /tmp/x'` (no heredoc) is
 * unchanged. A digest that dropped any other byte would change every `tool:bash` rule.
 */

/** Commands that run their arguments on another host. */
const REMOTE_SHELLS: Record<string, true> = { ssh: true, autossh: true, mosh: true };

/**
 * Wrappers that prefix a command without becoming the command: `sudo ssh …`, `timeout 30 ssh …`.
 * `timeout` and `nice` consume one operand of their own, so the scan skips a leading dash-option
 * run and one non-option operand after them.
 */
const COMMAND_PREFIXES: Record<string, true> = {
	sudo: true,
	env: true,
	nice: true,
	timeout: true,
	nohup: true,
	setsid: true,
	exec: true,
};

/** One lexical piece of the command line, with the source range it came from. */
interface Token {
	/** Verbatim source text, quotes included. */
	raw: string;
	/** Quote- and escape-removed text; empty for a separator. */
	value: string;
	/** Index of `raw` in the command. */
	start: number;
	/** True for a word, false for the whitespace or operator run between words. */
	word: boolean;
}

/** A word with its quotes and backslash escapes removed, for comparing command names. */
function unquote(raw: string): string {
	let value = "";
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (quote !== undefined) {
			if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
				value += raw[i + 1];
				i++;
				continue;
			}
			if (ch === quote) quote = undefined;
			else value += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < raw.length) {
			value += raw[i + 1];
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		value += ch;
	}
	return value;
}

/**
 * Lex a command into words and separators, tracking quotes so a `<<` inside a quoted string is
 * part of a word and never an opener. `$'...'` and `$"..."` are quoted the same way; the digest
 * only needs boundaries, so it does not expand them.
 */
function lex(command: string): Token[] {
	const tokens: Token[] = [];
	let start = 0;
	let word = false;
	let quote: "'" | '"' | undefined;
	const push = (end: number) => {
		if (end === start) return;
		const raw = command.slice(start, end);
		tokens.push({ raw, value: word ? unquote(raw) : "", start, word });
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote !== undefined) {
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				i++;
				continue;
			}
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			if (!word) {
				push(i);
				start = i;
				word = true;
			}
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			if (!word) {
				push(i);
				start = i;
				word = true;
			}
			quote = ch;
			continue;
		}
		const separator =
			ch === " " || ch === "\t" || ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")";
		if (separator === word) {
			push(i);
			start = i;
			word = !separator;
		}
	}
	push(command.length);
	return tokens;
}

/** The command name of one segment, after assignments and wrapper prefixes, or undefined. */
function commandName(tokens: readonly Token[], from: number, to: number): string | undefined {
	let i = from;
	while (i < to && !tokens[i]!.word) i++;
	while (i < to && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!.value)) {
		i++;
		while (i < to && !tokens[i]!.word) i++;
	}
	while (i < to && COMMAND_PREFIXES[tokens[i]!.value] === true) {
		const prefix = tokens[i]!.value;
		i++;
		while (i < to && !tokens[i]!.word) i++;
		while (i < to && tokens[i]!.word && tokens[i]!.value.startsWith("-")) {
			i++;
			while (i < to && !tokens[i]!.word) i++;
		}
		if ((prefix === "timeout" || prefix === "nice") && i < to && tokens[i]!.word) {
			i++;
			while (i < to && !tokens[i]!.word) i++;
		}
	}
	const name = i < to ? tokens[i]!.value : "";
	const slash = name.lastIndexOf("/");
	return name.length > 0 ? name.slice(slash + 1) : undefined;
}

/**
 * The command with each heredoc body removed whose opener's command is a remote shell. Every other
 * byte, including a local heredoc body and a heredoc piped into the remote shell, is unchanged.
 * Nested heredocs inside a removed body go with it. An unclosed heredoc stays, because its end
 * cannot be named.
 */
export function bashMatcherDigest(command: string): string {
	const tokens = lex(command);
	const removals: { start: number; end: number }[] = [];
	let segmentStart = 0;
	for (let i = 0; i <= tokens.length; i++) {
		const boundary = i === tokens.length || (!tokens[i]!.word && /[;&|()\n]/.test(tokens[i]!.raw));
		if (!boundary) continue;
		const name = commandName(tokens, segmentStart, i);
		if (name !== undefined && REMOTE_SHELLS[name] === true) {
			for (let t = segmentStart; t < i; t++) {
				const token = tokens[t]!;
				if (!token.word) continue;
				const operator = /^<<-?/.exec(token.raw);
				// A here-string (`<<<`) carries no body line, so there is nothing to remove.
				if (operator === null || token.raw.startsWith("<<<")) continue;
				const body = token.raw.slice(operator[0].length);
				const word = unquote(body);
				if (word.length === 0) continue;
				const lineStart = command.lastIndexOf("\n", token.start - 1) + 1;
				const lineEnd = command.indexOf("\n", token.start);
				if (lineEnd < 0) continue;
				const lines = command.split("\n");
				let openLine = 0;
				for (let at = 0; at < lineStart; at = command.indexOf("\n", at) + 1) openLine++;
				const strip = operator[0] === "<<-";
				let close = -1;
				for (let line = openLine + 1; line < lines.length; line++) {
					const text = strip ? lines[line]!.replace(/^\t+/, "") : lines[line]!;
					if (text === word) {
						close = line;
						break;
					}
				}
				if (close < 0) continue;
				let end = lineEnd + 1;
				for (let line = openLine + 1; line <= close; line++) end += lines[line]!.length + 1;
				removals.push({ start: lineEnd + 1, end });
			}
		}
		segmentStart = i + 1;
	}
	if (removals.length === 0) return command;
	removals.sort((a, b) => a.start - b.start);
	let out = "";
	let cursor = 0;
	for (const removal of removals) {
		if (removal.start < cursor) continue;
		out += command.slice(cursor, removal.start);
		cursor = removal.end;
	}
	return out + command.slice(cursor);
}
