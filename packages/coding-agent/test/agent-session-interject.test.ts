import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BTW_SHARE_MESSAGE_TYPE, renderBtwSharePrompt } from "@oh-my-pi/pi-coding-agent/session/btw-share";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { BtwHistoryRecord } from "@oh-my-pi/pi-tui/overlays/btw-history";
import { TempDir } from "@oh-my-pi/pi-utils";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

const btwThread: BtwHistoryRecord = {
	id: "t1",
	leafId: null,
	question: "why is the cache cold?",
	answer: "the prefix changed",
	status: "complete",
	createdAt: 1,
	updatedAt: 2,
	followUps: [
		{
			question: "which edit changed it?",
			answer: "the date reminder",
			status: "complete",
			createdAt: 3,
			updatedAt: 4,
		},
	],
};

describe("AgentSession.interject", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-interject-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function createSession(tools: AgentTool[], contexts: Context[]): AgentSession {
		const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				contexts.push(context);
				const callsTool = calls++ === 0 && tools.length > 0;
				const message: AssistantMessage = {
					role: "assistant",
					content: callsTool
						? [{ type: "toolCall", id: "tc-0", name: tools[0]!.name, arguments: {} }]
						: [{ type: "text", text: "Done." }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage,
					stopReason: callsTool ? "toolUse" : "stop",
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: callsTool ? "toolUse" : "stop", message });
				});
				return stream;
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		return new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
	}

	it("delivers a shared /btw thread mid-run without aborting the in-flight tool, framed as a user-shared side channel", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let abortSeen = false;
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "Blocks until released",
			parameters: type({}),
			execute: async (_id, _params, signal) => {
				started.resolve();
				signal?.addEventListener("abort", () => {
					abortSeen = true;
				});
				await release.promise;
				return { content: [{ type: "text", text: "SLOW_DONE" }] };
			},
		};
		const contexts: Context[] = [];
		session = createSession([slowTool], contexts);

		const run = session.prompt("go");
		await started.promise;
		await session.interject({
			customType: BTW_SHARE_MESSAGE_TYPE,
			prompt: renderBtwSharePrompt([btwThread])!,
			deliverAs: "aside",
			display: true,
			attribution: "user",
			details: { topicIds: ["t1"], turns: 2 },
		});
		expect(abortSeen).toBe(false);
		release.resolve();
		await run;
		await session.waitForIdle();

		expect(abortSeen).toBe(false);
		const seen = JSON.stringify(contexts[1]!.messages);
		expect(seen).toContain("SLOW_DONE");
		for (const part of [
			"side-channel thread",
			"user chose to share",
			"why is the cache cold?",
			"which edit changed it?",
			"the date reminder",
		]) {
			expect(seen).toContain(part);
		}
		const rows = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === BTW_SHARE_MESSAGE_TYPE,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ attribution: "user", display: true });
	});

	it("is hidden and agent-attributed by default, and nextTurn waits for the user's next prompt instead of starting one", async () => {
		const contexts: Context[] = [];
		session = createSession([], contexts);

		await session.interject({ prompt: "REMEMBER_THIS", deliverAs: "nextTurn" });
		expect(contexts).toHaveLength(0);

		await session.prompt("hello");
		await session.waitForIdle();
		expect(JSON.stringify(contexts[0]!.messages)).toContain("REMEMBER_THIS");
		const rows = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "interjection",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ attribution: "agent", display: false });
	});

	it("idle aside starts a turn the model sees", async () => {
		const contexts: Context[] = [];
		session = createSession([], contexts);

		await session.interject({ prompt: "WAKE_UP", deliverAs: "aside" });
		await session.waitForIdle();
		expect(contexts).toHaveLength(1);
		expect(JSON.stringify(contexts[0]!.messages)).toContain("WAKE_UP");
	});

	it("pi.interject hands an extension's prompt to the runtime as the same hidden message", async () => {
		const runtime = new ExtensionRuntime();
		const sent: unknown[] = [];
		Object.assign(runtime, {
			sendMessage: (message: unknown, options: unknown) => {
				sent.push({ message, options });
			},
		});
		const extension = await loadExtensionFromFactory(
			pi => pi.interject({ prompt: "GOAL_STEER", customType: "goal-steer", deliverAs: "steer", triggerTurn: false }),
			tempDir.path(),
			new EventBus(),
			runtime,
			"<test>",
		);
		expect(extension.path).toBe("<test>");
		expect(sent).toEqual([
			{
				message: { customType: "goal-steer", content: "GOAL_STEER", display: false, attribution: "agent" },
				options: { deliverAs: "steer", triggerTurn: false },
			},
		]);
	});
});
