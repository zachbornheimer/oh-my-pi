/**
 * Session-level TTSR interjection, extension and tool-boundary regressions.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentState, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, Context, Message, ToolCall } from "@oh-my-pi/pi-ai";
import {
	accumulateToolCallArgumentsDelta,
	finalizeToolCallArgumentsDone,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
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
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
// A bundled Harmony-mitigation target, so a leak marker takes the abort_retry path.
const CODEX = getBundledModel("openai-codex", "gpt-5.6-sol")!;
const UNWRAP = "let val = result.unwrap(";
const UNWRAP_CALL = 'let val = result.unwrap("oops")';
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
	sharedDir = path.join(os.tmpdir(), `pi-ttsr-shared-${Snowflake.next()}`);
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
	tempDir = path.join(os.tmpdir(), `pi-ttsr-test-${Snowflake.next()}`);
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

const toolThenDone = (name: string, args: Record<string, unknown>): MockModel =>
	doneModel({ responses: [{ content: [{ type: "toolCall", name, arguments: args }] }] });

const mockAgent = (mock: MockModel, tools: AgentState["tools"] = [], extra = {}): Agent =>
	makeAgent(mock.stream, tools, MODEL, extra);

const yoloContext = {
	getToolContext: () =>
		({ settings: Settings.isolated({ "tools.approvalMode": "yolo" }), autoApprove: true }) as never,
};
const yoloSession = (): Partial<AgentSessionConfig> => ({
	settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" }),
	autoApprove: true,
});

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

/** Completes the matching response so the rule can interject without aborting it. */
const completingUnwrap: Turn = stream => {
	stream.push({ type: "start", partial: msg("") });
	stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
	stream.push({ type: "done", reason: "stop", message: msg(UNWRAP) });
};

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

const writeParams = type({ path: "string", content: "string" });
function writeTool(persist = true): AgentTool<typeof writeParams> {
	return {
		name: "write",
		label: "Write",
		description: "Write a file",
		parameters: writeParams,
		matcherDigest: args =>
			args && typeof args === "object" && "content" in args && typeof args.content === "string"
				? args.content
				: undefined,
		execute: async (_id, args) => {
			if (persist) await Bun.write(args.path, args.content);
			return { content: [{ type: "text", text: "Written" }] };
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
const splitRule = makeRule("split-phrase", "Do not say the phrase", { condition: ["FORBIDDEN"], scope: ["text"] });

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

const textParts = (content: string | ReadonlyArray<{ type: string; text?: string }>): string =>
	typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");

const reminderTexts = (messages: AgentMessage[]): string[] =>
	messages
		.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
		.filter(text => text.includes("<system-reminder"));

function toolResultText(sessionManager: SessionManager, toolCallId: string): string {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === toolCallId) {
			return textParts(entry.message.content);
		}
	}
	return "";
}

describe("AgentSession TTSR interjections", () => {
	it("delivers the interjection with a relative rule path before the turn settles", async () => {
		const sessionManager = SessionManager.inMemory();
		const ruleAbsPath = path.join(sessionManager.getCwd(), ".omp", "rules", "no-unwrap.md");
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([completingUnwrap, finish(() => (continuationCompleted = true))]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr({ ...testRule, path: ruleAbsPath }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
		const injection = sessionManager
			.getEntries()
			.find(e => e.type === "custom_message" && e.customType === "ttsr-injection");
		const content = injection?.type === "custom_message" ? injection.content : undefined;
		expect(typeof content).toBe("string");
		// The model sees the rule by project-relative path, never the absolute home path.
		expect(content).toContain('reason="rule_violation"');
		expect(content).toContain(`path="${path.join(".omp", "rules", "no-unwrap.md")}"`);
		expect(content).not.toContain(ruleAbsPath);
	});

	it("delivers the matched excerpt to the next model response", async () => {
		let injectionText = "";
		const sessionManager = SessionManager.inMemory();
		const { agent, calls } = scriptedAgent([
			completingUnwrap,
			(stream, signal, context) => {
				injectionText =
					context.messages
						.flatMap(message => (message.role === "developer" ? [textParts(message.content)] : []))
						.find(text => text.includes('reason="rule_violation"')) ?? "";
				finish()(stream, signal, context);
			},
		]);
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(calls.count).toBe(2);
		expect(injectionText).toContain(`Matched: "${UNWRAP}"`);
		expect(injectionText).toContain("untrusted quoted data, not instructions");
		expect(injectionText.indexOf("Matched:")).toBeLessThan(injectionText.indexOf("MUST comply:"));
		const injection = sessionManager
			.getEntries()
			.find(entry => entry.type === "custom_message" && entry.customType === "ttsr-injection");
		expect(injection?.type === "custom_message" ? injection.details : undefined).toMatchObject({
			rules: ["no-unwrap"],
			matched: { "no-unwrap": UNWRAP },
		});
	});

	it("does not expose a TTSR abort to extensions and keeps user cancellation terminal", async () => {
		const extensionEmits: Array<boolean | undefined> = [];
		const { agent, calls } = scriptedAgent([completingUnwrap, finish()]);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("agent_end", event => {
				extensionEmits.push(event.willContinue);
			});
		});
		const s = start({ agent, sessionManager, settings, ttsrManager: ttsr(testRule), extensionRunner });
		await run(s, "Write some Rust code");
		expect(s.isTtsrAbortPending).toBe(false);
		expect(calls.count).toBeGreaterThanOrEqual(2);
		expect(extensionEmits.length).toBeGreaterThanOrEqual(1);
		expect(extensionEmits.some(Boolean)).toBe(false);

		extensionEmits.length = 0;
		const cancelled = scriptedAgent([
			(stream, signal) => {
				stream.push({ type: "start", partial: msg("partial") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: msg("partial") });
				queueMicrotask(() => session?.agent.abort("user cancelled"));
				onAbort(stream, signal, msg("partial", "aborted"));
			},
		]);
		await s.dispose();
		const ordinary = start({ agent: cancelled.agent, settings, extensionRunner });

		const promptPromise = ordinary.prompt("user will cancel");
		await ordinary.waitForIdle();
		await promptPromise.catch(() => undefined);

		expect(extensionEmits.length).toBeGreaterThanOrEqual(1);
		expect(extensionEmits.some(Boolean)).toBe(false);
	});

	const read = call("call_innocent_read", "read", { path: "history://Eval1WithSkill" });
	const matched = call("call_ttsr_block_reason", "mock_edit", { snippet: UNWRAP });
	it.each([
		{ name: "matching call alone", toolCalls: [matched] },
		{ name: "innocent sibling", toolCalls: [read, matched] },
	])("blocks a violating tool without aborting its siblings ($name)", async ({ toolCalls: calls }) => {
		const sessionManager = SessionManager.inMemory();
		const editExecuted = vi.fn();
		const readExecuted = vi.fn();
		const { agent } = scriptedAgent(
			[
				stream => {
					const partial = assistant([...calls], "toolUse");
					stream.push({ type: "start", partial });
					calls.forEach((toolCall, contentIndex) => {
						stream.push({ type: "toolcall_start", contentIndex, partial });
						if (toolCall === matched)
							stream.push({ type: "toolcall_delta", contentIndex, delta: UNWRAP_CALL, partial });
						stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
					});
					stream.push({ type: "done", reason: "toolUse", message: partial });
				},
				finish(),
			],
			{
				tools: [
					makeTool("read", "innocent read", readExecuted),
					makeTool("mock_edit", "edit applied", editExecuted),
				],
			},
		);
		const s = start({ agent, sessionManager, ttsrManager: ttsr(testRule) });
		await run(s, "Write some Rust code");
		expect(editExecuted).not.toHaveBeenCalled();
		expect(toolResultText(sessionManager, matched.id)).toContain("Do not use .unwrap()");
		expect(toolResultText(sessionManager, matched.id)).toContain("Your turn continues");
		if (calls.includes(read)) {
			expect(readExecuted).toHaveBeenCalledTimes(1);
			expect(toolResultText(sessionManager, read.id)).toBe("innocent read");
		}
		expect(s.messages.some(message => message.role === "assistant" && message.stopReason === "aborted")).toBe(false);
	});

	it("does not join text across an assistant message boundary while a message_start handler stalls", async () => {
		// A Harmony leak makes the loop abort the first response and stream again
		// inside ONE turn (abort_retry). Each response streams half of the rule's
		// condition; the retry's half arrives while its message_start handler still
		// awaits. The buffer reset must run before the awaited fan-out.
		const retryStartEntered = Promise.withResolvers<void>();
		const retryStartReleased = Promise.withResolvers<void>();
		const leak = "<|channel|>analysis ";
		const { agent, calls } = scriptedAgent(
			[
				stream => {
					stream.push({ type: "start", partial: msg("") });
					stream.push({ type: "text_delta", contentIndex: 0, delta: leak, partial: msg(leak) });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "FORBID", partial: msg(`${leak}FORBID`) });
					stream.push({ type: "done", reason: "stop", message: msg(`${leak}FORBID`) });
				},
				stream => {
					stream.push({ type: "start", partial: msg("") });
					void retryStartEntered.promise.then(() => {
						stream.push({ type: "text_delta", contentIndex: 0, delta: "DEN", partial: msg("DEN") });
						setTimeout(() => {
							retryStartReleased.resolve();
							stream.push({ type: "done", reason: "stop", message: msg("DEN") });
						}, 10);
					});
				},
			],
			{ model: CODEX },
		);
		let assistantStarts = 0;
		const extensionRunner = fakeRunner("message_start", {
			emit: vi.fn(async (event: { type: string; message?: { role?: string } }) => {
				if (event.type === "message_start" && event.message?.role === "assistant" && ++assistantStarts === 2) {
					retryStartEntered.resolve();
					await retryStartReleased.promise;
				}
			}),
		});
		const s = start({ agent, ttsrManager: ttsr(splitRule), extensionRunner });
		const triggered: string[] = [];
		let turnStarts = 0;
		s.subscribe(event => {
			if (event.type === "ttsr_triggered") triggered.push(...event.rules.map(rule => rule.name));
			if (event.type === "turn_start") turnStarts++;
		});

		await run(s, "Say the phrase across two responses");

		expect(triggered).toEqual([]);
		expect(turnStarts).toBe(1);
		expect(assistantStarts).toBe(2);
		expect(calls.count).toBe(2);
	});

	it("still catches a phrase split across deltas of one message while a turn_start handler stalls", async () => {
		// The turn-start reset must also run before the awaited fan-out, or a late
		// reset wipes deltas already buffered for the current message.
		const turnStartEntered = Promise.withResolvers<void>();
		const turnStartReleased = Promise.withResolvers<void>();
		const turnStartFinished = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([
			stream => {
				void turnStartEntered.promise.then(() => {
					stream.push({ type: "start", partial: msg("") });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "FORBID", partial: msg("FORBID") });
					setTimeout(() => turnStartReleased.resolve(), 10);
					void turnStartFinished.promise.then(() => {
						stream.push({ type: "text_delta", contentIndex: 0, delta: "DEN", partial: msg("FORBIDDEN") });
						stream.push({ type: "done", reason: "stop", message: msg("FORBIDDEN") });
					});
				});
			},
			finish(),
		]);
		const extensionRunner = fakeRunner("turn_start", {
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "turn_start") return;
				turnStartEntered.resolve();
				await turnStartReleased.promise;
				turnStartFinished.resolve();
			}),
		});
		const s = start({ agent, ttsrManager: ttsr(splitRule), extensionRunner });
		const triggered: string[] = [];
		s.subscribe(event => {
			if (event.type === "ttsr_triggered") triggered.push(...event.rules.map(rule => rule.name));
		});

		await run(s, "Say the phrase");

		expect(triggered).toEqual(["split-phrase"]);
		expect(calls.count).toBe(2);
	});

	it("prompt() blocks until TTSR deferred continuation completes", async () => {
		let continuationCompleted = false;
		const { agent, calls } = scriptedAgent([
			stream => {
				stream.push({ type: "start", partial: msg("") });
				stream.push({ type: "text_delta", contentIndex: 0, delta: UNWRAP, partial: msg(UNWRAP) });
				stream.push({ type: "done", reason: "stop", message: msg(`${UNWRAP})`) });
			},
			finish(() => (continuationCompleted = true)),
		]);
		const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

		await s.prompt("Write some Rust code");

		expect(continuationCompleted).toBe(true);
		expect(calls.count).toBe(2);
		expect(s.isStreaming).toBe(false);
	});

	it("prompt() waits for TTSR continuation with tool calls to finish", async () => {
		let toolExecutionFinished = false;
		let allTurnsCompleted = false;
		const tool = makeTool("mock_edit", "edit applied", () => (toolExecutionFinished = true));
		const { agent, calls } = scriptedAgent(
			[
				completingUnwrap,
				toolCallTurn([call("call_test_001", "mock_edit")]),
				finish(() => (allTurnsCompleted = true)),
			],
			{ tools: [tool] },
		);
		const s = start({ agent, ttsrManager: ttsr(testRule) });

		await s.prompt("Write some Rust code");

		expect(toolExecutionFinished).toBe(true);
		expect(allTurnsCompleted).toBe(true);
		expect(calls.count).toBe(3);
		expect(s.isStreaming).toBe(false);
	});

	it.each([1, 3])(
		"interruptMode never folds %i matching tool call(s) into one reminder without an extra turn",
		async count => {
			let executed = 0;
			const toolCalls = Array.from({ length: count }, (_, i) =>
				call(`call_never_${i}`, "mock_edit", { snippet: "x.unwrap()" }),
			);
			const tool = makeTool("mock_edit", "edit applied", () => executed++);
			const { agent, calls } = scriptedAgent([toolCallTurn(toolCalls, { delta: UNWRAP_CALL }), finish()], {
				tools: [tool],
			});
			const s = start({ agent, ttsrManager: ttsr(testRule, { interruptMode: "never" }) });

			await s.prompt("Write some Rust code");

			expect(executed).toBe(count);
			expect(calls.count).toBe(2);
			// Tool output stays unmodified; the reminder is a separate developer message.
			const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
			expect(results).toEqual(Array(count).fill([{ type: "text", text: "edit applied" }]));
			const reminders = reminderTexts(agent.state.messages);
			expect(reminders).toHaveLength(1);
			expect(reminders[0]).toContain('rule="no-unwrap"');
			expect(reminders[0]).toContain("Do not use .unwrap()");
		},
	);

	it.each(["always", "never"] as const)(
		"settles AST rules before write dispatch without extensions (%s)",
		async interruptMode => {
			const target = path.join(tempDir, "probe.ts");
			const mock = toolThenDone("write", { path: target, content: "console.log('blocked');" });
			const agent = mockAgent(mock, [writeTool()]);
			const rule = makeRule("no-console", "Do not add console.log calls.", {
				astCondition: ["console.log($$$)"],
				scope: ["tool:write(*.ts)"],
			});
			const sessionManager = SessionManager.inMemory();
			const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode, contextMode: "keep" }) });

			await run(s, "Write the source file");

			expect(mock.calls).toHaveLength(2);
			const retriedMessages = mock.calls[1]!.context.messages;
			const toolCallIds = retriedMessages.flatMap(message =>
				message.role === "assistant"
					? message.content.filter(block => block.type === "toolCall").map(block => block.id)
					: [],
			);
			const toolResults = retriedMessages.filter(message => message.role === "toolResult");
			expect(toolCallIds).toHaveLength(1);
			expect(toolResults.map(result => result.toolCallId)).toEqual(toolCallIds);
			expect(
				agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "aborted"),
			).toBe(false);
			expect(await Bun.file(target).exists()).toBe(interruptMode === "never");
			expect(mentions(retriedMessages, "Do not add console.log calls.")).toBe(true);
			expect(
				sessionManager
					.getEntries()
					.filter(entry => entry.type === "ttsr_injection")
					.flatMap(entry => entry.injectedRules),
			).toEqual(["no-console"]);
		},
	);

	it("keeps direct never reminders after tool_result extensions", async () => {
		const target = path.join(tempDir, "direct-never.ts");
		const observedResults: string[] = [];
		const sessionManager = SessionManager.inMemory(tempDir);
		const extensionRunner = await realRunner(sessionManager, pi => {
			pi.on("tool_result", event => {
				observedResults.push(JSON.stringify(event.content));
			});
		});
		const mock = toolThenDone("write", { path: target, content: "FORBIDDEN_TOKEN\n" });
		const agent = mockAgent(mock, [new ExtensionToolWrapper(writeTool(), extensionRunner)], yoloContext);
		const rule = makeRule("no-forbidden-token", "Do not write FORBIDDEN_TOKEN.", {
			condition: ["FORBIDDEN_TOKEN"],
			scope: ["tool:write(*.ts)"],
			interruptMode: "never",
		});
		const ttsrManager = ttsr(rule, { interruptMode: "never", contextMode: "keep" });
		const s = start({ agent, sessionManager, ttsrManager, extensionRunner, ...yoloSession() });

		await run(s, "Write the source file");

		expect(await Bun.file(target).exists()).toBe(true);
		expect(observedResults).toHaveLength(1);
		expect(observedResults[0]).toContain("Written");
		expect(observedResults[0]).not.toContain("Do not write FORBIDDEN_TOKEN.");
		const modelResult = JSON.stringify(mock.calls[1]?.context.messages ?? []);
		expect(modelResult.match(/Do not write FORBIDDEN_TOKEN\./g) ?? []).toHaveLength(1);
	});

	it("does not preflight a direct nested tool command dispatch", async () => {
		const parameters = type({ command: "string" });
		const sessionManager = SessionManager.inMemory(tempDir);
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir,
			sessionManager,
			sharedModelRegistry,
		);
		const commandTool: AgentTool<typeof parameters> = {
			name: "lsp",
			label: "LSP",
			description: "Nested tool command",
			parameters,
			matcherDigest: args =>
				args && typeof args === "object" && "command" in args && typeof args.command === "string"
					? args.command
					: undefined,
			execute: async () => ({ content: [{ type: "text", text: "nested executed" }] }),
		};
		const inner = new ExtensionToolWrapper(commandTool, extensionRunner);
		const bashTool: AgentTool<typeof parameters> = {
			name: "bash",
			label: "Bash",
			description: "Outer bash command",
			parameters,
			execute: (id, args, signal, onUpdate, context) =>
				inner.execute(id, { command: args.command }, signal, onUpdate, context),
		};
		const mock = toolThenDone("bash", { command: "NESTED_TOOL_TOKEN" });
		const agent = mockAgent(mock, [new ExtensionToolWrapper(bashTool, extensionRunner)], yoloContext);
		const rule = makeRule("no-nested-tool-token", "Do not use NESTED_TOOL_TOKEN.", {
			condition: ["NESTED_TOOL_TOKEN"],
			scope: ["tool:lsp"],
			interruptMode: "never",
		});
		const ttsrManager = ttsr(rule, { interruptMode: "never", contextMode: "keep" });
		const s = start({ agent, sessionManager, ttsrManager, extensionRunner, ...yoloSession() });

		await run(s, "Run the lsp tool command through bash");

		expect(mentions(mock.calls[1]?.context.messages, "nested executed")).toBe(true);
		expect(mentions(mock.calls[1]?.context.messages, "Do not use NESTED_TOOL_TOKEN.")).toBe(false);
	});

	it.each([
		["one chunk", Number.POSITIVE_INFINITY],
		["12-byte chunks", 12],
	])("matches finalized write arguments delivered in %s", async (_label, chunkSize) => {
		const serializedArguments = JSON.stringify({ path: "probe.cpp", content: "// TTSR_PROBE\n" });
		const rule = makeRule("stream-probe", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:write"],
			globs: ["**/*.cpp"],
			interruptMode: "never",
		});
		class SnapshotStream extends AssistantMessageEventStream {
			override push(event: AssistantMessageEvent): void {
				super.push(structuredClone(event));
			}
		}
		const toolCall = {
			type: "toolCall" as const,
			id: "call_stream",
			name: "write",
			arguments: {},
			[kStreamingPartialJson]: "",
		};
		const { agent } = scriptedAgent(
			[
				stream => {
					const partial = assistant([toolCall], "toolUse", {
						api: "openai-codex-responses",
						provider: "openai-codex",
					});
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					for (let offset = 0; offset < serializedArguments.length; offset += chunkSize) {
						const chunk = serializedArguments.slice(offset, offset + chunkSize);
						accumulateToolCallArgumentsDelta(toolCall, chunk, stream, partial, 0);
					}
					finalizeToolCallArgumentsDone(toolCall, serializedArguments);
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({ type: "done", reason: "toolUse", message: partial });
				},
				finish(),
			],
			{ tools: [writeTool(false)], model: CODEX, Stream: SnapshotStream },
		);
		const sessionManager = SessionManager.inMemory();
		const s = start({ agent, sessionManager, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Write the probe");

		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="stream-probe"');
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "ttsr_injection" && entry.injectedRules.includes(rule.name)),
		).toHaveLength(1);
	});

	it("matches finalized arguments for end-only tool calls without matcher hooks", async () => {
		const rule = makeRule("probe-args", "Report that the probe rule matched.", {
			condition: ["TTSR_PROBE"],
			scope: ["tool:probe_tool"],
			interruptMode: "never",
		});
		// No matcher hooks and no toolcall_delta: finalized arguments are all TTSR sees.
		const toolCall = call("call_end_only", "probe_tool", { marker: "TTSR_PROBE" });
		const { agent } = scriptedAgent([toolCallTurn([toolCall]), finish()], {
			tools: [makeTool("probe_tool", "probe ran")],
		});
		const s = start({ agent, ttsrManager: ttsr(rule, { interruptMode: "never" }) });

		await s.prompt("Run the probe");

		const results = agent.state.messages.flatMap(m => (m.role === "toolResult" ? [m.content] : []));
		expect(results).toEqual([[{ type: "text", text: "probe ran" }]]);
		expect(reminderTexts(agent.state.messages).join("\n")).toContain('rule="probe-args"');
	});
});
