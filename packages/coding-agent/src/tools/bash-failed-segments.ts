/**
 * The model-facing notice for commands that failed without deciding the call's exit status: a `;`/`&&` segment a
 * later one outlived, or a pipeline producer. The status stays bash's; the notice only says what it hides.
 */
import type { ShellTrace, ShellTraceBytes, ShellTraceNode } from "@oh-my-pi/pi-wire";

/** Segments one notice names; the rest are counted. */
const MAX_SEGMENTS = 4;
/** Characters of a segment's command the notice keeps. */
const MAX_COMMAND_CHARS = 120;
/** A producer whose reader left (`yes | head -1`). */
const SIGPIPE_STATUS = 141;
/** Programs whose status 1 is an answer (no match, files differ, false), not a failure. */
const STATUS_ONE_ANSWERS: Record<string, true> = {
	grep: true,
	egrep: true,
	fgrep: true,
	zgrep: true,
	rg: true,
	pgrep: true,
	diff: true,
	cmp: true,
	test: true,
	"[": true,
};
/** What follows the condition list of `if`, `elif`, `while` and `until`. */
const CONDITION_TAIL = /^(?:[\s;]|#[^\n]*\n)*(?:then|do)\b/;

function decode(value: ShellTraceBytes): string {
	return typeof value === "string" ? value : Buffer.from(value).toString();
}

function ran(node: ShellTraceNode): boolean {
	return node.state === "ok" || node.state === "fail";
}

function answersWithStatusOne(argv: readonly ShellTraceBytes[]): boolean {
	const words = argv.map(decode);
	let at = 0;
	// `timeout [options] DURATION program …` reports the program's status.
	if (words[0] === "timeout") {
		for (at = 1; words[at]?.startsWith("-"); at++) {
			if (words[at] === "-s" || words[at] === "-k") at++;
		}
		at++;
	}
	const name = words[at]?.slice(words[at]!.lastIndexOf("/") + 1);
	if (name === undefined) return false;
	if (name !== "git") return Object.hasOwn(STATUS_ONE_ANSWERS, name);
	for (at++; words[at]?.startsWith("-"); at++) {
		if (words[at] === "-C" || words[at] === "-c") at++;
	}
	return words[at] === "grep" || words[at] === "diff";
}

/** The nodes whose status is the unit's own, from its last root statement down to the command that set it. */
function deciding(nodes: readonly ShellTraceNode[]): Set<number> {
	const found = new Set<number>();
	let current = nodes.findLastIndex(node => node.p === undefined && ran(node));
	while (current >= 0) {
		found.add(current);
		const node = nodes[current]!;
		if (node.k === "simple") {
			// A bare assignment takes its status from the substitution inside it; parents precede children.
			if (!node.argv) {
				for (let index = current + 1; index < nodes.length; index++) {
					const parent = nodes[index]!.p;
					if (parent !== undefined && found.has(parent)) found.add(index);
				}
			}
			break;
		}
		const parent = current;
		current = nodes.findLastIndex(child => child.p === parent && ran(child));
	}
	return found;
}

/** Whether the script itself consumed the status: `||`, `!`, or a condition. */
function consumed(nodes: readonly ShellTraceNode[], index: number, source: Buffer): boolean {
	for (let node = nodes[index]!; node.p !== undefined; node = nodes[node.p]!) {
		const parent = nodes[node.p]!;
		if (node.k === "pipeline") {
			if (source[node.lo] === 0x21 /* ! */) return true;
			if (node.state === "fail" && parent.k === "and_or" && parent.state === "ok") return true;
		} else if (
			node.k === "and_or" &&
			(parent.k === "if" || parent.k === "while" || parent.k === "until") &&
			CONDITION_TAIL.test(source.toString("utf8", node.hi, node.hi + 256))
		) {
			return true;
		}
	}
	return false;
}

function hasFailedDescendant(nodes: readonly ShellTraceNode[], index: number): boolean {
	const within = new Set([index]);
	for (let child = index + 1; child < nodes.length; child++) {
		const node = nodes[child]!;
		if (node.p === undefined || !within.has(node.p)) continue;
		if (node.k === "simple" && node.st) return true;
		within.add(child);
	}
	return false;
}

/**
 * One bounded line naming each such command of `trace` and its raw status, or undefined when there is none.
 *
 * A command is quoted as written, never as expanded (`argv` can hold secrets), and passed through `sanitize` before
 * it is cut. Only commands written in the call's own text count: a script read at run time, or run by a wrapper such
 * as `timeout`, is reported by the command that ran it.
 */
export function formatFailedSegmentsNotice(trace: ShellTrace, sanitize?: (text: string) => string): string | undefined {
	const units = trace.units.filter(unit => unit.at !== undefined && !unit.callout);
	const last = units.findLastIndex(unit => unit.nodes.some(ran));
	const failed = new Set<string>();
	let script: Buffer | undefined;
	for (let u = 0; u <= last; u++) {
		const unit = units[u]!;
		const nodes = unit.nodes;
		let final: Set<number> | undefined;
		for (let index = 0; index < nodes.length; index++) {
			const node = nodes[index]!;
			const status = node.st;
			if (node.k !== "simple" || node.state !== "fail" || !status || status === SIGPIPE_STATUS || node.bg) continue;
			if (u === last && (final ??= deciding(nodes)).has(index)) continue;
			const argv = node.argv;
			if (argv) {
				if (decode(argv[0]!) === "return" || (status === 1 && answersWithStatusOne(argv))) continue;
			} else if (hasFailedDescendant(nodes, index)) {
				continue;
			}
			script ??= Buffer.from(trace.script);
			const source = script.subarray(unit.at, unit.bytes === undefined ? undefined : unit.at! + unit.bytes);
			if (consumed(nodes, index, source)) continue;
			const written = source.toString("utf8", node.lo, node.hi);
			let command = (sanitize?.(written) ?? written).replace(/\s*[\r\n]+\s*/g, " ").trim();
			if (!command) continue;
			if (command.length > MAX_COMMAND_CHARS) command = `${command.slice(0, MAX_COMMAND_CHARS)}…`;
			failed.add(`\`${command}\` status ${status}`);
		}
	}
	if (failed.size === 0) return undefined;
	const named = [...failed].slice(0, MAX_SEGMENTS).join(", ");
	const more = failed.size > MAX_SEGMENTS ? `, +${failed.size - MAX_SEGMENTS} more` : "";
	return `[failed segment${failed.size > 1 ? "s" : ""}: ${named}${more}]`;
}
