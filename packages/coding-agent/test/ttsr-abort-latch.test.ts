/**
 * A TTSR match interjects. It must not abort the turn or latch abortPending.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, ASIDE_MESSAGE_DISCARD, type AgentOptions, type CommittableAsideMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const UNWRAP = "let val = result.unwrap(";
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

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-ttsr-latch-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	AsyncJobManager.resetForTests();
	vi.restoreAllMocks();
});

type ScriptedTurn = (stream: AssistantMessageEventStream, signal: AbortSignal | undefined, context: Context) => void;

function scriptedAgent(turns: ScriptedTurn[]): { agent: Agent } {
	let calls = 0;
	const streamFn: AgentOptions["streamFn"] = (_model, context, options) => {
		const turn = turns[Math.min(calls++, turns.length - 1)]!;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => turn(stream, options?.signal, context));
		return stream;
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: MODEL, systemPrompt: ["Test"], tools: [] },
		streamFn,
		convertToLlm,
	});
	return { agent };
}

const assistantMessage = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: ZERO_USAGE,
	stopReason: "stop",
	timestamp: Date.now(),
});

/** Streams `text` to a normal stop. A match must not abort this stream. */
function completingText(text: string): ScriptedTurn {
	return stream => {
		const message = assistantMessage(text);
		stream.push({ type: "start", partial: assistantMessage("") });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};
}

const rulePath = "/tmp/no-unwrap.md";
const testRule: Rule = {
	name: "no-unwrap",
	path: rulePath,
	content: "Do not use .unwrap()",
	condition: ["\\.unwrap\\("],
	_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
};

function createTtsrManager(): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	manager.addRule(testRule);
	return manager;
}

describe("TTSR interject", () => {
	it("keeps the turn and queues an interjection instead of aborting", async () => {
		const { agent } = scriptedAgent([completingText(UNWRAP), completingText("ok")]);
		const s = new AgentSession({
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: sharedModelRegistry,
			agent,
			ttsrManager: createTtsrManager(),
		});
		session = s;

		await s.prompt("Write some Rust code");
		await s.waitForIdle();

		expect(s.isStreaming).toBe(false);
		expect(s.isTtsrAbortPending).toBe(false);
		const assistant = s.messages.find((message): message is AssistantMessage => message.role === "assistant");
		expect(assistant?.stopReason).toBe("stop");
		expect(assistant?.content).toEqual([{ type: "text", text: UNWRAP }]);
		const injection = s.messages.find(
			(message): message is CustomMessage => message.role === "custom" && message.customType === "ttsr-injection",
		);
		expect(injection?.content).toContain("Your turn continues");
		expect(injection?.content).not.toContain("Output interrupted");
	});
	for (const droppedBy of ["discard", "rewind"] as const) {
		it(`allows a once rule to match again after its interjection is dropped by ${droppedBy}`, async () => {
			const queueAside = IrcBridge.prototype.queueAside;
			let rewind: Promise<void> | undefined;
			let interjectionDropped = false;
			vi.spyOn(IrcBridge.prototype, "queueAside").mockImplementation(function (this: IrcBridge, messages) {
				if (
					interjectionDropped ||
					!messages.some(message => message.role === "custom" && message.customType === "ttsr-injection")
				) {
					queueAside.call(this, messages);
					return;
				}
				interjectionDropped = true;
				if (droppedBy === "discard") {
					for (const message of messages) {
						(message as CommittableAsideMessage)[ASIDE_MESSAGE_DISCARD]?.(new Error("aborted"));
					}
				} else {
					queueAside.call(this, messages);
					rewind = session!.abortForRewind();
				}
			});
			const { agent } = scriptedAgent([completingText(UNWRAP), completingText(UNWRAP), completingText("ok")]);
			const s = new AgentSession({
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				modelRegistry: sharedModelRegistry,
				agent,
				ttsrManager: createTtsrManager(),
			});
			session = s;
			await s.prompt("Write some Rust code");
			await s.waitForIdle();
			expect(s.messages.some(message => message.role === "custom" && message.customType === "ttsr-injection")).toBe(
				false,
			);
			await rewind;
			await s.prompt("Try again");
			await s.waitForIdle();
			const injection = s.messages.find(
				(message): message is CustomMessage => message.role === "custom" && message.customType === "ttsr-injection",
			);
			expect(injection?.content).toContain("Your turn continues");
		});
	}
});
