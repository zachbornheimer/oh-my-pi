import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	tokenUsage,
	type AnswerFor,
	type Judge,
	type JudgmentRequest,
	type JudgmentResult,
	type Questions,
} from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../src/config/model-registry";
import {
	COMPLETION_HOOK_TIMEOUT_MS,
	type CompletionHookRegistration,
	testSetCompletionHookTimeoutMs,
} from "../src/extensibility/extensions/completion-hooks";
import { ExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../src/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "../src/extensibility/extensions/runner";
import type { ExtensionFactory, SessionStopEvent, StopHandlerRun } from "../src/extensibility/extensions/types";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";
import { noopContextActions, noopExtensionActions } from "./helpers/sdk-bare-session";

const directories: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
	testSetCompletionHookTimeoutMs(COMPLETION_HOOK_TIMEOUT_MS);
	await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

async function load(...factories: ExtensionFactory[]) {
	const runtime = new ExtensionRuntime();
	const extensions = await Promise.all(
		factories.map((factory, index) =>
			loadExtensionFromFactory(factory, process.cwd(), new EventBus(), runtime, `extension-${index}`),
		),
	);
	const runner = new ExtensionRunner(
		extensions,
		runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);
	runner.initialize(noopExtensionActions(), noopContextActions());
	return { runner, extensions };
}

const stop = (signal = new AbortController().signal): Omit<SessionStopEvent, "type"> => ({
	messages: [],
	turn_id: 1,
	session_id: "completion-test",
	stop_hook_active: false,
	signal,
});

async function questionFiles() {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-completion-hooks-"));
	directories.push(directory);
	const json = path.join(directory, "checks.json");
	const yaml = path.join(directory, "checks.yaml");
	await Bun.write(json, JSON.stringify({ ready: { instructions: "Is this ready?" } }));
	await Bun.write(
		yaml,
		"ready:\n  instructions: Is this complete?\n  criteria:\n    accept: Ready\n    reject: More work required\n",
	);
	return { json, yaml };
}

function judgeWith(answer: (question: Questions[string], id: string) => unknown, calls: JudgmentRequest[] = []): Judge {
	return {
		label: "test",
		async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
			calls.push(request);
			const answers = Object.fromEntries(
				Object.entries(request.questions).map(([id, question]) => [id, answer(question, id)]),
			) as { [K in keyof Q]: AnswerFor<Q[K]> };
			return { api: "test", provider: "test", model: "test", answers, usage: tokenUsage(0, 0) };
		},
	};
}

it("keeps a failed extension import as an unavailable completion gate", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "completion-import-"));
	directories.push(directory);
	const filename = path.join(directory, "broken.ts");
	await fs.writeFile(filename, `throw new Error("load failed"); export default () => {};`);
	const loaded = await loadExtensions([filename], directory);
	expect(loaded.errors).toHaveLength(1);
	const runner = new ExtensionRunner(
		loaded.extensions,
		loaded.runtime,
		directory,
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);
	runner.initialize(noopExtensionActions(), noopContextActions());
	expect(await runner.emitSessionStop(stop())).toMatchObject({
		decision: "block",
		obligation: { id: "extension-load", unavailable: true },
	});
});
describe("host completion hook registration", () => {
	it("runs questionless hooks through the real loader/runner without obtaining a Judge or exposing tools", async () => {
		let called = false;
		const { runner, extensions } = await load(pi => {
			const { register } = pi;
			register({
				on: "stop",
				questions: [],
				hook: ({ event, ctx, answers, signal }) => {
					called = true;
					expect(event.type).toBe("session_stop");
					expect(ctx.agent.kind).toBe("main");
					expect(answers).toEqual({});
					expect(signal.aborted).toBe(false);
					return { decision: "allow" };
				},
			});
		});
		const judge = vi.spyOn(runner, "getJudge").mockImplementation(() => {
			throw new Error("must not resolve");
		});
		expect(await runner.emitSessionStop(stop())).toBeUndefined();
		expect(called).toBe(true);
		expect(judge).not.toHaveBeenCalled();
		expect(extensions[0].tools.size).toBe(0);
	});

	it("batches JSON and YAML questions, isolates duplicate ids across gates and preserves sibling blocks", async () => {
		const files = await questionFiles();
		const calls: JudgmentRequest[] = [];
		const { runner } = await load(pi => {
			pi.register({
				on: "stop",
				questions: [{ file: files.json }],
				hook: ({ answers }) => {
					expect(answers.ready).toEqual({ type: "noul", noul: 0.9 });
					return { decision: "allow", message: "Review completed." };
				},
			});
			pi.register({
				on: "stop",
				questions: [{ file: files.yaml }],
				hook: ({ answers }) => {
					expect(answers.ready).toEqual({
						type: "choice",
						choice: "reject",
						probabilities: { accept: 0, reject: 1 },
						confidence: 1,
					});
					return {
						decision: "block",
						message: "Missing verification",
						obligation: { id: "verified", progress: "before" },
					};
				},
			});
		});
		runner.setToolCallPreflight({
			judge: () =>
				judgeWith(
					question =>
						question.type === "noul"
							? { type: "noul", noul: 0.9 }
							: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 }, confidence: 1 },
					calls,
				),
		});
		const runs: StopHandlerRun[] = [];
		const result = await runner.emitSessionStop(stop(), run => runs.push(run));
		expect(result).toMatchObject({
			decision: "block",
			reason: "Missing verification",
			issuer: "extension-0#stop:1",
			obligation: { id: "verified", progress: "before" },
			additionalContext: "Review completed.\n\nMissing verification",
		});
		expect(runs.filter(run => !run.started).map(run => run.issuer)).toEqual([
			"extension-0#stop:0",
			"extension-0#stop:1",
		]);
		expect(calls).toHaveLength(1);
		expect(Object.keys(calls[0].questions)).toHaveLength(2);
	});

	it.each(["missing", "invalid", "throw", "timeout"])(
		"blocks when a hook returns %s rather than explicit permission",
		async mode => {
			let signal: AbortSignal | undefined;
			const hook = (async (input: Parameters<CompletionHookRegistration["hook"]>[0]) => {
				signal = input.signal;
				if (mode === "throw") throw new Error("review failed");
				if (mode === "timeout") return await Promise.withResolvers<never>().promise;
				return mode === "missing" ? undefined : { decision: "maybe" };
			}) as unknown as CompletionHookRegistration["hook"];
			const { runner } = await load(pi => pi.register({ on: "stop", hook }));
			if (mode === "timeout") testSetCompletionHookTimeoutMs(10);
			expect(await runner.emitSessionStop(stop())).toMatchObject({
				decision: "block",
				issuer: "extension-0#stop:0",
				obligation: { unavailable: true },
			});
			if (mode === "timeout") expect(signal?.aborted).toBe(true);
		},
	);

	it("gives a registered gate its own budget, past the generic handler timeout", async () => {
		testSetExtensionHandlerTimeoutMs(10);
		const { runner } = await load(pi =>
			pi.register({
				on: "stop",
				hook: async () => {
					await Bun.sleep(60);
					return { decision: "allow" };
				},
			}),
		);
		expect(await runner.emitSessionStop(stop())).toBeUndefined();
	});

	it.each(["unavailable", "missing", "invalid", "throw"])(
		"blocks on %s Judge answers without calling the hook",
		async mode => {
			const files = await questionFiles();
			const hook = vi.fn(() => ({ decision: "allow" as const }));
			const { runner } = await load(pi => pi.register({ on: "stop", questions: [{ file: files.json }], hook }));
			if (mode !== "unavailable")
				runner.setToolCallPreflight({
					judge: () =>
						judgeWith(() => {
							if (mode === "throw") throw new Error("offline");
							return mode === "missing" ? undefined : { type: "noul", noul: NaN };
						}),
				});
			expect(await runner.emitSessionStop(stop())).toMatchObject({
				decision: "block",
				obligation: { unavailable: true },
			});
			expect(hook).not.toHaveBeenCalled();
		},
	);

	it("blocks unreadable question files and duplicate ids in one gate", async () => {
		const files = await questionFiles();
		for (const questions of [[{ file: `${files.json}.missing` }], [{ file: files.json }, { file: files.json }]]) {
			const hook = vi.fn(() => ({ decision: "allow" as const }));
			const { runner } = await load(pi => pi.register({ on: "stop", questions, hook }));
			expect(await runner.emitSessionStop(stop())).toMatchObject({ decision: "block" });
			expect(hook).not.toHaveBeenCalled();
		}
	});

	it("attributes legacy handlers and resolves private actions only within the gate owner", async () => {
		const execute = vi.fn(async () => {});
		const { runner } = await load(
			pi => {
				pi.registerStopAction("repair", execute);
				pi.register({ on: "stop", hook: () => ({ decision: "allow" }) });
			},
			pi => pi.on("session_stop", () => ({ decision: "block", reason: "legacy" })),
		);
		const runs: StopHandlerRun[] = [];
		expect(await runner.emitSessionStop(stop(), run => runs.push(run))).toMatchObject({
			decision: "block",
			issuer: "extension-1",
		});
		expect(runs.filter(run => !run.started).map(run => run.issuer)).toEqual(["extension-0#stop:0", "extension-1"]);
		await runner.getStopAction("extension-0#stop:0", "repair")?.({}, new AbortController().signal);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(runner.getStopAction("extension-1", "repair")).toBeUndefined();
	});

	it("resolves question paths beside the extension rather than the session cwd", async () => {
		const files = await questionFiles();
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi =>
				pi.register({
					on: "stop",
					questions: [{ file: "checks.json" }],
					hook: ({ answers }) => ({
						decision: (answers.ready as { noul: number }).noul > 0.8 ? "allow" : "block",
					}),
				}),
			process.cwd(),
			new EventBus(),
			runtime,
			path.join(path.dirname(files.json), "extension.ts"),
		);
		const runner = new ExtensionRunner(
			[extension],
			runtime,
			process.cwd(),
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		runner.initialize(noopExtensionActions(), noopContextActions());
		runner.setToolCallPreflight({ judge: () => judgeWith(() => ({ type: "noul", noul: 0.9 })) });
		expect(await runner.emitSessionStop(stop())).toBeUndefined();
	});

	it("does not run later gates after an earlier gate refuses completion", async () => {
		const later = vi.fn(() => ({ decision: "allow" as const }));
		const { runner } = await load(
			pi => pi.register({ on: "stop", hook: () => ({ decision: "block", message: "Run verification" }) }),
			pi => pi.register({ on: "stop", hook: later }),
		);
		expect(await runner.emitSessionStop(stop())).toMatchObject({
			decision: "block",
			reason: "Run verification",
			issuer: "extension-0#stop:0",
		});
		expect(later).not.toHaveBeenCalled();
	});

	it("rejects malformed obligation metadata instead of accepting a broken host state", async () => {
		const { runner } = await load(pi =>
			pi.register({
				on: "stop",
				hook: (() => ({
					decision: "block",
					obligation: { id: 7 },
				})) as unknown as CompletionHookRegistration["hook"],
			}),
		);
		expect(await runner.emitSessionStop(stop())).toMatchObject({
			decision: "block",
			reason: "Completion hook returned invalid obligation metadata",
			obligation: { unavailable: true },
		});
	});
	it("releases cancelled hook waits without reporting a successful evaluation", async () => {
		const started = Promise.withResolvers<void>();
		const controller = new AbortController();
		const { runner } = await load(pi =>
			pi.register({
				on: "stop",
				hook: async () => {
					started.resolve();
					return await Promise.withResolvers<never>().promise;
				},
			}),
		);
		const runs: StopHandlerRun[] = [];
		const pending = runner.emitSessionStop(stop(controller.signal), run => runs.push(run));
		await started.promise;
		controller.abort();
		expect(await pending).toBeUndefined();
		expect(runs).toEqual([{ issuer: "extension-0#stop:0", started: true }]);
	});
});
