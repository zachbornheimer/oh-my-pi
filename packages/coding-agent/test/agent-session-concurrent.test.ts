/**
 * Tests for AgentSession concurrent prompt guard.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentState, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { TtsrSettings } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;
let tempDir: string;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-concurrent-shared-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedAuthStorage.keys.setRuntime("openai-codex", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

beforeEach(() => {
	tempDir = path.join(os.tmpdir(), `pi-concurrent-test-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	removeSyncWithRetries(tempDir);
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

function start(config: Partial<AgentSessionConfig> & Pick<AgentSessionConfig, "agent">): AgentSession {
	session = new AgentSession({
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: sharedModelRegistry,
		...config,
	});
	return session;
}

async function run(s: AgentSession, text = "First message"): Promise<void> {
	await s.prompt(text);
	await s.waitForIdle();
}

function makeAgent(streamFn: AgentOptions["streamFn"], tools: AgentState["tools"], model = MODEL, extra = {}): Agent {
	return new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools },
		streamFn,
		convertToLlm,
		...extra,
	});
}

const doneModel = (options: MockModelOptions = {}): MockModel =>
	createMockModel({ handler: () => ({ content: ["Done"] }), ...options });

const mockAgent = (mock: MockModel, tools: AgentState["tools"] = [], extra = {}): Agent =>
	makeAgent(mock.stream, tools, MODEL, extra);

type Turn = (stream: AssistantMessageEventStream, signal: AbortSignal | undefined, context: Context) => void;

/** Agent whose Nth model request plays `turns[N]` (the last turn repeats). */
function scriptedAgent(
	turns: Turn[],
	{ tools = [], model = MODEL, Stream = AssistantMessageEventStream } = {} as {
		tools?: AgentState["tools"];
		model?: typeof MODEL;
		Stream?: typeof AssistantMessageEventStream;
	},
): { agent: Agent; calls: { count: number } } {
	const calls = { count: 0 };
	const agent = makeAgent(
		(_model, context, options) => {
			const turn = turns[Math.min(calls.count++, turns.length - 1)]!;
			const stream = new Stream();
			queueMicrotask(() => turn(stream, options?.signal, context));
			return stream;
		},
		tools,
		model,
	);
	return { agent, calls };
}

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
		...extra,
	};
}

const msg = (text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage =>
	assistant([{ type: "text", text }], stopReason);

const call = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function onAbort(stream: AssistantMessageEventStream, signal: AbortSignal | undefined, error: AssistantMessage): void {
	signal?.addEventListener("abort", () => stream.push({ type: "error", reason: "aborted", error }), { once: true });
}

function finish(onStart?: () => void): Turn {
	return stream => {
		const message = msg("ok");
		stream.push({ type: "start", partial: message });
		onStart?.();
		stream.push({ type: "done", reason: "stop", message });
	};
}

function toolCallTurn(calls: ToolCall[], { delta, done = true } = {} as { delta?: string; done?: boolean }): Turn {
	return (stream, signal) => {
		const partial = assistant([...calls], "toolUse");
		onAbort(stream, signal, assistant([...calls], "aborted"));
		stream.push({ type: "start", partial });
		calls.forEach((toolCall, contentIndex) => {
			stream.push({ type: "toolcall_start", contentIndex, partial });
			if (delta) stream.push({ type: "toolcall_delta", contentIndex, delta, partial });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
		});
		if (done) stream.push({ type: "done", reason: "toolUse", message: partial });
	};
}

function makeTool(name: string, text: string, onRun: () => unknown = () => {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: type({}),
		execute: async () => {
			await onRun();
			return { content: [{ type: "text" as const, text }] };
		},
	};
}

function makeRule(name: string, content: string, extra: Partial<Rule>): Rule {
	const rulePath = `/tmp/${name}.md`;
	return {
		name,
		path: rulePath,
		content,
		_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
		...extra,
	};
}

const testRule = makeRule("no-unwrap", "Do not use .unwrap()", { condition: ["\\.unwrap\\("] });

function ttsr(rule: Rule, settings: Partial<TtsrSettings> = {}): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
		...settings,
	});
	manager.addRule(rule);
	return manager;
}

/** Mock ExtensionRunner that reports handlers only for `handled`. */
function fakeRunner(handled: string, overrides: Record<string, unknown> = {}): ExtensionRunner {
	return {
		emit: vi.fn().mockResolvedValue(undefined),
		emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		hasHandlers: vi.fn((eventType: string) => eventType === handled),
		emitSessionStop: vi.fn().mockResolvedValue(undefined),
		...overrides,
	} as unknown as ExtensionRunner;
}

async function realRunner(sessionManager: SessionManager, factory: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, tempDir, new EventBus(), runtime, "test-extension");
	return new ExtensionRunner([extension], runtime, tempDir, sessionManager, sharedModelRegistry);
}

const mentions = (messages: Message[] | undefined, text: string): boolean =>
	JSON.stringify(messages ?? []).includes(text);

describe("AgentSession concurrent prompt guard", () => {
	it("continues a main session from session_stop feedback before settling", async () => {
		const mock = doneModel();
		const stopEvents: Array<{
			messages: AgentMessage[];
			stop_hook_active: boolean;
			session_id: string;
			turn_id: number;
			last_assistant_message?: AgentMessage;
		}> = [];
		const eventOrder: string[] = [];
		const extensionRunner = fakeRunner("session_stop", {
			emit: vi.fn((event: { type: string }) => {
				eventOrder.push(event.type);
				return Promise.resolve(undefined);
			}),
			emitSessionStop: vi.fn((event: (typeof stopEvents)[number]) => {
				eventOrder.push("session_stop");
				stopEvents.push(event);
				return Promise.resolve(
					stopEvents.length === 1
						? { continue: true, additionalContext: "Mission incomplete; continue." }
						: undefined,
				);
			}),
		});
		const s = start({ agent: mockAgent(mock), extensionRunner });

		await run(s);

		expect(mock.calls).toHaveLength(2);
		expect(mentions(mock.calls[1]?.context.messages, "Mission incomplete; continue.")).toBe(true);
		expect(eventOrder.filter(type => type === "session_stop" || type === "agent_end")).toEqual([
			"session_stop",
			"agent_end",
			"session_stop",
			"agent_end",
		]);
		expect(stopEvents.map(event => event.stop_hook_active)).toEqual([false, true]);
		expect(stopEvents.map(event => event.turn_id)).toEqual([0, 0]);
		expect(stopEvents[0]?.session_id).toBe(s.sessionId);
		expect(stopEvents[0]?.last_assistant_message?.role).toBe("assistant");
		expect(JSON.stringify(stopEvents[1]?.messages.filter(m => m.role === "user"))).toContain("First message");
	});

	const continueWith = (text: string) => (n: number) =>
		n === 1 ? { continue: true, additionalContext: text } : undefined;
	it.each<{
		name: string;
		mock?: MockModelOptions;
		stop?: (n: number) => unknown;
		acp?: boolean;
		sub?: boolean;
		calls: number;
		stops: number;
		text?: string;
	}>([
		{
			name: "uses a non-empty reason when additional context is empty",
			stop: n => (n === 1 ? { continue: true, additionalContext: "", reason: "Fallback reason." } : undefined),
			calls: 2,
			stops: 2,
			text: "Fallback reason.",
		},
		{
			name: "caps consecutive advisory continuations at eight",
			stop: () => ({ continue: true, additionalContext: "Run another advisory pass." }),
			calls: 9,
			stops: 9,
		},
		{
			name: "keeps hard blocks active beyond eight attempts",
			stop: n =>
				n <= 10
					? { decision: "block", reason: "Run another pass.", obligation: { id: "review", progress: `p${n}` } }
					: undefined,
			calls: 11,
			stops: 11,
		},
		{
			name: "caps hard-stop continuation attempts at three under shared gate",
			stop: n => (n <= 10 ? { decision: "block", reason: "Run another pass." } : undefined),
			calls: 3,
			stops: 3,
		},
		{
			name: "continues once when a hard block omits context",
			stop: n => (n === 1 ? { decision: "block" } : undefined),
			calls: 2,
			stops: 2,
		},
		{
			name: "fires only after empty-stop recovery reaches a final stop",
			mock: { responses: [{ content: [""] }, { content: ["Recovered"] }] },
			calls: 2,
			stops: 1,
		},
		{
			name: "fires after the empty-stop retry cap settles",
			mock: { responses: Array.from({ length: 4 }, () => ({ content: [""] })) },
			calls: 4,
			stops: 1,
		},
		{
			name: "continues in ACP sessions with deferred client turns",
			stop: continueWith("ACP stop continuation."),
			acp: true,
			calls: 2,
			stops: 2,
			text: "ACP stop continuation.",
		},
		{ name: "emits session_stop once for subagent sessions", sub: true, calls: 1, stops: 1 },
	])("session_stop $name", async ({ mock: mockOptions, stop = () => undefined, acp, sub, calls, stops, text }) => {
		const mock = doneModel(mockOptions);
		let stopCount = 0;
		const emitSessionStop = vi.fn(() => Promise.resolve(stop(++stopCount)));
		const extensionRunner = fakeRunner("session_stop", { emitSessionStop });
		const s = start({ agent: mockAgent(mock), extensionRunner, agentKind: sub ? "sub" : undefined });
		if (acp) s.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

		await run(s);

		expect(mock.calls).toHaveLength(calls);
		expect(emitSessionStop).toHaveBeenCalledTimes(stops);
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "agent_end", messages: expect.any(Array) });
		if (text) expect(mentions(mock.calls[1]?.context.messages, text)).toBe(true);
	});

	it("resets the session_stop continuation cap after a new human prompt", async () => {
		const mock = doneModel();
		const extensionRunner = fakeRunner("session_stop", {
			emitSessionStop: vi.fn(() => Promise.resolve({ decision: "block", reason: "Run another pass." })),
		});
		const s = start({ agent: mockAgent(mock), extensionRunner });
		await s.prompt("First message");
		await s.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(3);
		await s.prompt("Second message");
		await s.waitForIdle();
		expect(mock.calls).toHaveLength(6);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(6);
	});
	it("reports streaming while a tool is still executing", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool = makeTool("blocking_tool", "done", async () => {
			started.resolve();
			await release.promise;
		});
		const { agent } = scriptedAgent([toolCallTurn([call("call-blocking", "blocking_tool")]), finish()], {
			tools: [tool],
		});
		const s = start({ agent });

		const prompt = s.prompt("Run the blocking tool");
		await started.promise;
		// `UiHelpers.renderInitialMessages` uses this exact predicate to retain
		// dangling toolCalls in pendingTools during a focus rebuild.
		expect(s.isStreaming).toBe(true);
		release.resolve();
		await prompt;
		expect(s.isStreaming).toBe(false);
	});

	it("does not emit session_stop when abort starts before the settle pass", async () => {
		const extensionRunner = fakeRunner("session_stop");
		const s = start({ agent: mockAgent(doneModel()), extensionRunner });
		const settleGate = Promise.withResolvers<void>();
		const settleReached = Promise.withResolvers<void>();
		vi.spyOn(s.goalRuntime, "onAgentEnd").mockImplementation(() => {
			settleReached.resolve();
			return settleGate.promise;
		});

		const promptPromise = s.prompt("First message");
		await settleReached.promise;
		const abortPromise = s.abort();
		settleGate.resolve();
		await abortPromise;
		await promptPromise;
		await s.waitForIdle();

		expect(extensionRunner.emitSessionStop).not.toHaveBeenCalled();
	});

	it("cancels an active session_stop pass without applying stale continuation feedback", async () => {
		const mock = doneModel();
		const stopStarted = Promise.withResolvers<void>();
		const stopHook = Promise.withResolvers<{ continue: true; additionalContext: string }>();
		let firstStopSignal: AbortSignal | undefined;
		let stopCount = 0;
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("session_stop", event => {
				if (++stopCount !== 1) return;
				firstStopSignal = event.signal;
				stopStarted.resolve();
				return stopHook.promise;
			});
		});
		const extensionErrors: string[] = [];
		extensionRunner.onError(error => extensionErrors.push(error.error));
		const s = start({ agent: mockAgent(mock), sessionManager, extensionRunner });

		const promptPromise = s.prompt("First message");
		await stopStarted.promise;
		let abortSettled = false;
		const abortPromise = s.abort().then(() => {
			abortSettled = true;
		});
		await scheduler.yield();
		expect(abortSettled).toBe(true);
		expect(firstStopSignal?.aborted).toBe(true);
		stopHook.resolve({ continue: true, additionalContext: "Should not run after abort." });
		await abortPromise;
		await promptPromise;
		await s.waitForIdle();

		expect(extensionErrors).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		expect(s.queuedMessageCount).toBe(0);
		await run(s, "Second message");
		expect(mock.calls).toHaveLength(2);
		expect(mentions(mock.calls[1]?.context.messages, "Should not run after abort.")).toBe(false);
	});

	it("does not restart after a message_end listener aborts the completed run", async () => {
		const mock = doneModel();
		const extensionRunner = fakeRunner("session_stop", {
			emitSessionStop: vi.fn(() => Promise.resolve({ continue: true, additionalContext: "Must not restart." })),
		});
		const s = start({ agent: mockAgent(mock), extensionRunner });
		let abortPromise: Promise<void> | undefined;
		s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") abortPromise = s.abort();
		});

		await s.prompt("First message");
		await abortPromise;
		await s.waitForIdle();

		expect(extensionRunner.emitSessionStop).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
		expect(s.queuedMessageCount).toBe(0);
	});

	it("queues extension follow-up user messages on an idle session without starting a turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });

		await s.sendUserMessage("hello from session_start", { deliverAs: "followUp" });

		expect(mock.calls).toHaveLength(0);
		expect(s.queuedMessageCount).toBe(1);
	});

	// Wire transports fire the next prompt from the public agent_end listener; a slow
	// extension agent_end handler must not hold that event back.
	it("does not let extension notifications block public agent_end", async () => {
		const extensionGate = Promise.withResolvers<void>();
		const extensionRunner = fakeRunner("", {
			emit: vi.fn((event: { type: string }) =>
				event.type === "agent_end" ? extensionGate.promise : Promise.resolve(undefined),
			),
		});
		const s = start({ agent: mockAgent(doneModel()), extensionRunner });
		const publicAgentEnd = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "agent_end") publicAgentEnd.resolve();
		});

		await s.prompt("First message");
		await publicAgentEnd.promise;
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "agent_end", messages: expect.any(Array) });

		extensionGate.resolve();
		await s.waitForIdle();
	});

	it("queues idle ACP client-triggered custom messages instead of starting an ownerless turn", async () => {
		const mock = doneModel();
		const s = start({ agent: mockAgent(mock) });
		s.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });

		await s.prompt("First message");
		expect(s.isStreaming).toBe(false);
		const callsAfterFirstPrompt = mock.calls.length;
		await s.sendCustomMessage(
			{ customType: "async-result", content: "Background result", display: true, attribution: "agent" },
			{ deliverAs: "followUp", triggerTurn: true },
		);
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt);
		expect(s.isStreaming).toBe(false);

		await s.prompt("Next user prompt");
		await s.dispose();
		session = undefined;
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt + 1);
		expect(mentions(mock.calls.at(-1)?.context.messages, "Background result")).toBe(true);
	});
});

it("continues exactly once when TTSR blocks a tool call under a required review", async () => {
	const sessionManager = SessionManager.inMemory();
	const reviewed: string[] = [];
	const extensionRunner = await realRunner(sessionManager, pi => {
		pi.on(
			"assistant_message",
			event => {
				reviewed.push(event.message.stopReason);
			},
			{ required: true },
		);
	});
	let executed = 0;
	const tool = makeTool("mock_edit", "edit applied", () => executed++);
	const { agent, calls } = scriptedAgent(
		[toolCallTurn([call("blocked", "mock_edit", { snippet: "x.unwrap()" })]), finish()],
		{ tools: [tool] },
	);
	agent.transformAssistantMessage = async (message, signal) => {
		await extensionRunner.emitAssistantMessage(message, signal);
	};
	const s = start({ agent, sessionManager, extensionRunner, ttsrManager: ttsr(testRule) });
	await s.prompt("Write some Rust code");
	expect(executed).toBe(0);
	expect(agent.state.incomplete).toBeUndefined();
	expect(calls.count).toBe(2);
	expect(reviewed).toEqual(["toolUse", "stop"]);
	expect(
		sessionManager.getEntries().flatMap(entry => (entry.type === "ttsr_injection" ? entry.injectedRules : [])),
	).toEqual(["no-unwrap"]);
});

it("a genuine required review rejection stays incomplete and never retries", async () => {
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await realRunner(sessionManager, pi => {
		pi.on(
			"assistant_message",
			() => {
				throw new Error("review unavailable");
			},
			{ required: true },
		);
	});
	const { agent, calls } = scriptedAgent([finish()]);
	agent.transformAssistantMessage = async (message, signal) => {
		await extensionRunner.emitAssistantMessage(message, signal);
	};
	const s = start({ agent, sessionManager, extensionRunner, ttsrManager: ttsr(testRule) });
	await s.prompt("Write some Rust code");
	expect(agent.state.incomplete?.reason).toContain("review unavailable");
	expect(calls.count).toBe(1);
});

it("keeps the finalized text when the user aborts a pending required review", async () => {
	const sessionManager = SessionManager.inMemory();
	const reviewStarted = Promise.withResolvers<void>();
	const extensionRunner = await realRunner(sessionManager, pi => {
		pi.on(
			"assistant_message",
			() => {
				reviewStarted.resolve();
				return new Promise<void>(() => {});
			},
			{ required: true },
		);
	});
	const { agent, calls } = scriptedAgent([finish()]);
	agent.transformAssistantMessage = async (message, signal) => {
		await extensionRunner.emitAssistantMessage(message, signal);
	};
	const s = start({ agent, sessionManager, extensionRunner });
	const promptPromise = s.prompt("Write some Rust code");
	await reviewStarted.promise;
	await s.abort();
	await promptPromise;
	await s.waitForIdle();

	const assistants = agent.state.messages.filter(message => message.role === "assistant");
	expect(assistants).toHaveLength(1);
	expect(assistants[0]?.stopReason).toBe("aborted");
	expect(assistants[0]?.content).toEqual([{ type: "text", text: "ok" }]);
	expect(agent.state.incomplete).toBeUndefined();
	expect(calls.count).toBe(1);
});
