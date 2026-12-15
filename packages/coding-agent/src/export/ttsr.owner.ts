/**
 * TTSR judgment and prose-recovery helpers. The stream matcher owns which rules match; this module owns
 * asking the judge about completed output and choosing the safe prose prefix before a violation.
 */
import type { Judge, JudgeOptions, NoulQuestion } from "@oh-my-pi/pi-ai";
import { truncateToTokens } from "@oh-my-pi/pi-natives";
import type { Rule } from "../capability/rule";
import type { LinearRegExp } from "@oh-my-pi/pi-utils/regex";
import type { TtsrMatchContext } from "./ttsr";

/** One completed assistant output (reply, reasoning, or one file of a tool call) as rules see it. */
export interface TtsrOutput {
	content: string;
	context: TtsrMatchContext;
	/** How warnings name the output, e.g. "reply" or "`edit` call on `src/a.ts`". */
	subject: string;
}

/** A judged rule eligible for one output, with its question. */
export interface JudgedCandidate {
	rule: Rule;
	question: string;
}

/** Yes-probability at or above which a judged rule counts as violated. */
export const JUDGED_RULE_THRESHOLD = 0.7;
/**
 * Jev tokens of output content sent per judgment. Jev rejects a judgment branch
 * past ~33k tokens (`max_tokens_exceeded`), and each branch also carries the
 * request template, the state keys, the subject and one question.
 */
export const JUDGED_CONTENT_MAX_TOKENS = 32_000;

/** Longest prefix of `text` within `maxTokens` Jev tokens, never ending on half a surrogate pair. */
export function jevPrefix(text: string, maxTokens: number): string {
	const end = truncateToTokens(text, maxTokens);
	return end === text.length ? text : text.slice(0, end);
}

/**
 * Ask every candidate's question about `output` in one request — Jev bills the
 * shared state once — and return the rules judged violated. Judge failures
 * propagate to the caller.
 */
export async function judgeRules(
	judge: Judge,
	output: TtsrOutput,
	candidates: readonly JudgedCandidate[],
	options?: JudgeOptions,
): Promise<Rule[]> {
	const questions: Record<string, NoulQuestion> = {};
	for (const [index, candidate] of candidates.entries()) {
		questions[`q${index}`] = { type: "noul", instructions: candidate.question };
	}
	const { answers } = await judge.judge(
		{ state: { output: output.subject, content: jevPrefix(output.content, JUDGED_CONTENT_MAX_TOKENS) }, questions },
		options,
	);
	return candidates
		.filter((_, index) => answers[`q${index}`].noul >= JUDGED_RULE_THRESHOLD)
		.map(candidate => candidate.rule);
}

/** Complete safe paragraphs before the first condition match; fenced examples do not split paragraphs. */
export function acceptedParagraphPrefix(text: string, conditions: readonly LinearRegExp[]): string {
	let first = Infinity;
	for (const condition of conditions) {
		condition.lastIndex = 0;
		const match = condition.exec(text);
		if (match) first = Math.min(first, match.index);
	}
	if (!Number.isFinite(first)) return "";
	// A blank line inside a fenced example is not a paragraph boundary.
	let end = 0;
	let fence = "";
	for (const line of text.slice(0, first).matchAll(/^([^\n]*)\n/gm)) {
		const body = line[1].trim();
		const marker = body.match(/^(\x60{3,}|~{3,})/)?.[1];
		if (!fence && marker) fence = marker;
		else if (fence && body.startsWith(fence) && marker === body) fence = "";
		else if (!fence && !body) end = line.index + line[0].length;
	}
	return text.slice(0, end);
}
