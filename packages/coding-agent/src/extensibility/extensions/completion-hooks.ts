import * as path from "node:path";
import {
	judgeQuestions,
	renderQuestion,
	type Judge,
	type Question,
	type QuestionFile,
	type Questions,
} from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type {
	Extension,
	ExtensionContext,
	SessionStopEvent,
	SessionStopEventResult,
	StopObligationClaim,
} from "./types";

/** Host-owned completion input. Answers retain the canonical Judge answer objects. */
export interface CompletionHookInput {
	event: SessionStopEvent;
	ctx: ExtensionContext;
	answers: Record<string, unknown>;
	signal: AbortSignal;
}

export interface CompletionHookResult {
	decision: "allow" | "block";
	message?: string;
	obligation?: StopObligationClaim;
}

export interface CompletionHookRegistration {
	on: "stop";
	/** Paths relative to the registering extension's source directory. */
	questions?: readonly { file: string }[];
	hook(input: CompletionHookInput): CompletionHookResult | Promise<CompletionHookResult>;
}

interface RegisteredCompletionHook {
	issuer: string;
	owner: string;
	baseDir: string;
	registration: CompletionHookRegistration;
}

type CompletionHandler = (event: SessionStopEvent, ctx: ExtensionContext) => Promise<SessionStopEventResult>;
const registrations = new WeakMap<object, RegisteredCompletionHook>();

/** Register through the ordinary session_stop channel; only the host resolves its Judge. */
export function registerCompletionHook(
	extension: Extension,
	registration: CompletionHookRegistration,
	cwd: string,
): void {
	if (registration.on !== "stop" || typeof registration.hook !== "function") {
		throw new TypeError("register expects { on: 'stop', hook }");
	}
	const handlers = extension.handlers.get("session_stop") ?? [];
	const handler: CompletionHandler = async () => {
		throw new Error("Completion hooks require the host completion dispatcher");
	};
	const owner = extension.path;
	registrations.set(handler, {
		issuer: `${owner}#stop:${handlers.length}`,
		owner,
		baseDir: path.isAbsolute(extension.resolvedPath) ? path.dirname(extension.resolvedPath) : cwd,
		registration,
	});
	handlers.push(handler as (...args: unknown[]) => Promise<unknown>);
	extension.handlers.set("session_stop", handlers);
}

export function completionHookIssuer(handler: object): string | undefined {
	return registrations.get(handler)?.issuer;
}

export function completionHookOwner(handler: object): string | undefined {
	return registrations.get(handler)?.owner;
}

/**
 * How long one registered gate may take to answer. A gate may run a model review before it decides, which the
 * generic handler budget cannot hold: a gate cut off there never answers, so its completion can never be accepted.
 */
export const COMPLETION_HOOK_TIMEOUT_MS = 300_000;
let completionHookTimeoutMs = COMPLETION_HOOK_TIMEOUT_MS;

export function completionHookTimeout(): number {
	return completionHookTimeoutMs;
}

export function testSetCompletionHookTimeoutMs(timeoutMs: number): void {
	completionHookTimeoutMs = timeoutMs;
}
export function completionHookFailure(message: string): SessionStopEventResult {
	return { decision: "block", reason: message, obligation: { id: "completion", unavailable: true } };
}

function questionFile(value: unknown): QuestionFile {
	if (!isRecord(value) || Array.isArray(value)) throw new TypeError("Question file must be a question-id map");
	for (const [id, spec] of Object.entries(value)) {
		if (!isRecord(spec) || typeof spec.instructions !== "string" || !spec.instructions.trim()) {
			throw new TypeError(`Question ${id} must have instructions`);
		}
		if (spec.criteria !== undefined) {
			const criteria = spec.criteria;
			if (
				Array.isArray(criteria)
					? criteria.some(level => typeof level !== "string")
					: !isRecord(criteria) ||
						Object.values(criteria).some(rubric => rubric !== null && typeof rubric !== "string")
			)
				throw new TypeError(`Question ${id} has invalid criteria`);
		}
	}
	return value as unknown as QuestionFile;
}

function validAnswer(question: Question, answer: unknown): boolean {
	if (!isRecord(answer) || answer.type !== question.type) return false;
	switch (question.type) {
		case "noul":
			return typeof answer.noul === "number" && Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1;
		case "score":
			return (
				typeof answer.score === "number" &&
				Number.isFinite(answer.score) &&
				answer.score >= 0 &&
				answer.score <= question.criteria.length - 1
			);
		case "choice":
			return typeof answer.choice === "string" && Object.hasOwn(question.criteria, answer.choice);
		case "box": {
			const box = answer.box;
			return (
				isRecord(box) &&
				["top", "bottom", "left", "right"].every(
					key => typeof box[key] === "number" && Number.isFinite(box[key]) && box[key] >= 0 && box[key] <= 1,
				)
			);
		}
	}
}

interface PreparedHook {
	questions: Questions;
	keys: Map<string, string>;
	error?: string;
}

/** One event, one state and one canonical Judge call for every compatible registered gate. */
export class CompletionHookBatch {
	#prepared?: Promise<Map<object, PreparedHook>>;
	#answers?: Promise<Record<string, unknown>>;

	constructor(
		readonly extensions: readonly Extension[],
		readonly event: SessionStopEvent,
		readonly getJudge: () => Judge | undefined,
		readonly cwd: string,
		readonly timeoutMs: number,
	) {}

	async #prepare(): Promise<Map<object, PreparedHook>> {
		const prepared = new Map<object, PreparedHook>();
		for (const extension of this.extensions) {
			for (const handler of extension.handlers.get("session_stop") ?? []) {
				const registered = registrations.get(handler);
				if (!registered) continue;
				const item: PreparedHook = { questions: Object.create(null), keys: new Map() };
				prepared.set(handler, item);
				try {
					for (const source of registered.registration.questions ?? []) {
						const filename = path.resolve(registered.baseDir, source.file);
						const text = await Bun.file(filename).text();
						const parsed: unknown = /\.ya?ml$/i.test(filename) ? Bun.YAML.parse(text) : JSON.parse(text);
						for (const [id, question] of Object.entries(judgeQuestions(questionFile(parsed)))) {
							if (item.keys.has(id)) throw new Error(`Duplicate completion question ${id}`);
							const key = `${prepared.size}:${id}`;
							item.keys.set(id, key);
							item.questions[key] = renderQuestion(question, { event: this.event, cwd: this.cwd });
						}
					}
				} catch (error) {
					item.error = error instanceof Error ? error.message : String(error);
				}
			}
		}
		return prepared;
	}

	async run(handler: object, ctx: ExtensionContext, signal: AbortSignal): Promise<SessionStopEventResult> {
		const registered = registrations.get(handler);
		if (!registered) throw new Error("Unknown completion hook");
		const prepared = (this.#prepared ??= this.#prepare());
		const all = await prepared;
		const item = all.get(handler)!;
		if (item.error) return completionHookFailure(`Completion questions failed: ${item.error}`);
		const answers: Record<string, unknown> = Object.create(null);
		if (item.keys.size > 0) {
			this.#answers ??= (async () => {
				const questions: Questions = Object.create(null);
				for (const candidate of all.values()) if (!candidate.error) Object.assign(questions, candidate.questions);
				const judge = this.getJudge();
				if (!judge) throw new Error("Completion Judge is unavailable");
				return (
					await judge.judge(
						{ state: JSON.stringify({ event: this.event, cwd: this.cwd }), questions },
						{ signal: AbortSignal.any([this.event.signal, AbortSignal.timeout(this.timeoutMs)]) },
					)
				).answers;
			})();
			let batchAnswers: Record<string, unknown>;
			try {
				batchAnswers = await this.#answers;
			} catch (error) {
				return completionHookFailure(
					`Completion Judge failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (signal.aborted || this.event.signal.aborted) return completionHookFailure("Completion hook was cancelled");
			for (const [id, key] of item.keys) {
				if (!validAnswer(item.questions[key], batchAnswers?.[key])) {
					return completionHookFailure(`Completion Judge omitted or invalidated answer ${id}`);
				}
				answers[id] = batchAnswers[key];
			}
		}
		if (signal.aborted || this.event.signal.aborted) return completionHookFailure("Completion hook was cancelled");
		const result = await registered.registration.hook({ event: this.event, ctx, answers, signal });
		if (signal.aborted || this.event.signal.aborted) return completionHookFailure("Completion hook was cancelled");
		if (
			!isRecord(result) ||
			(result.decision !== "allow" && result.decision !== "block") ||
			(result.message !== undefined && typeof result.message !== "string")
		) {
			return completionHookFailure("Completion hook must return an explicit allow or block decision");
		}
		if (result.obligation !== undefined) {
			const claim = result.obligation;
			if (
				!isRecord(claim) ||
				typeof claim.id !== "string" ||
				!claim.id.trim() ||
				(claim.progress !== undefined && typeof claim.progress !== "string") ||
				(claim.unavailable !== undefined && claim.unavailable !== true)
			) {
				return completionHookFailure("Completion hook returned invalid obligation metadata");
			}
			const action = claim.action;
			if (
				action !== undefined &&
				(!isRecord(action) ||
					typeof action.basis !== "string" ||
					!isRecord(action.args) ||
					(typeof action.tool === "string") === (typeof action.handler === "string"))
			) {
				return completionHookFailure("Completion hook returned invalid obligation action");
			}
		}
		return result.decision === "allow"
			? { ...(result.message && { additionalContext: result.message }) }
			: {
					decision: "block",
					reason: result.message || "Completion hook blocked completion",
					obligation: result.obligation ?? { id: "completion" },
				};
	}
}
