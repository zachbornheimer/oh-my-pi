import { describe, expect, it, vi } from "bun:test";
import type { Agent, AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";

const TEXT: TtsrMatchContext = { source: "text" };

/** A probe-check rule loaded from markdown, so the frontmatter parse is part of the path under test. */
function probeRule(frontmatter: string) {
	const content = String.raw`---
condition: '(?i)\bprobes?\b'
scope: text
${frontmatter}---
Check the claim before continuing.
`;
	return buildRuleFromMarkdown(
		"probe-check.md",
		content,
		"probe-check.md",
		createSourceMeta("test", "probe-check.md", "project"),
	);
}

/** One completed assistant text whose reminder lands inside the turn: stream it, record what fired, end the turn. */
function completeTurn(manager: TtsrManager, text: string): string[] {
	manager.resetBuffer();
	const matches = manager.checkDelta(text, TEXT, { final: true });
	manager.markInjected(matches);
	manager.incrementMessageCount();
	return matches.map(rule => rule.name);
}

/** A coordinator over a minimal session host, plus a driver that streams one assistant turn through it. */
function harness(frontmatter: string) {
	const messages: AgentMessage[] = [];
	const queued: AgentMessage[] = [];
	const interjections: AgentMessage[] = [];
	const scheduleAgentContinue = vi.fn();
	const host = {
		agent: {
			state: { messages, tools: [], isStreaming: false },
			abort: vi.fn(),
			followUp: (message: AgentMessage) => queued.push(message),
			hasQueuedMessages: () => queued.length > 0,
			replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
			appendMessage: (message: AgentMessage) => messages.push(message),
			waitForIdle: async () => undefined,
		} as unknown as Agent,
		sessionManager: {
			getCwd: () => "/tmp",
			appendCustomMessageEntry: vi.fn(),
			appendTtsrInjection: vi.fn(),
		} as unknown as SessionManager,
		emitSessionEvent: vi.fn(async () => undefined),
		schedulePostPromptTask: () => undefined,
		deliverRuleInterjection: (message: AgentMessage, channel: string) => {
			if (channel === "followUp") return queued.push(message);
			interjections.push(message);
			messages.push(message);
			if (message.role === "custom") coordinator.markInjectedFromDetails(message.details);
		},
		scheduleAgentContinue,
		promptGeneration: () => 0,
	} as unknown as TtsrCoordinatorHost;
	const manager = new TtsrManager({ interruptMode: "always", repeatMode: "once" });
	manager.addRule(probeRule(frontmatter));
	const coordinator = new TtsrCoordinator(host, manager);
	let timestamp = 0;

	/** Streams one assistant turn and returns whether TTSR aborted it. A match interjects and does not abort. */
	async function respond(text: string): Promise<boolean> {
		for (const delivered of queued.splice(0)) {
			messages.push(delivered);
			if (delivered.role === "custom") coordinator.markInjectedFromDetails(delivered.details);
		}
		const message = { role: "assistant", content: [], timestamp: ++timestamp } as unknown as AssistantMessage;
		messages.push(message);
		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		const event = {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: message },
		} as unknown as AgentEvent;
		const interrupted = await coordinator.checkMessageUpdate(event);
		coordinator.onAssistantMessageEnd({ ...message, stopReason: "stop" } as AssistantMessage);
		coordinator.onTurnEnd();
		return interrupted;
	}

	return { respond, queued, interjections, scheduleAgentContinue };
}

describe("TTSR per-rule repeatMode", () => {
	it.each<[string, ConstructorParameters<typeof TtsrManager>[0], string]>([
		["repeatMode: always\n", { repeatMode: "once" }, "1111"],
		["", { repeatMode: "once" }, "1000"],
		["repeatMode: after-gap\n", { repeatMode: "once", repeatGap: 3 }, "1001"],
	])("honors per-rule %j over the global policy %j (fires per probing turn: %s)", (frontmatter, options, fired) => {
		const manager = new TtsrManager(options);
		manager.addRule(probeRule(frontmatter));
		const turns = ["I'll probe the endpoint.", "Probe results look fine.", "Two probes came back.", "And a probe."];
		expect(turns.map(text => (completeTurn(manager, text).length > 0 ? "1" : "0")).join("")).toBe(fired);
		expect(completeTurn(manager, "The build is green.")).toEqual([]);
	});

	it("interjects without aborting, and a later turn can match again under repeatMode always", async () => {
		const { respond, interjections, scheduleAgentContinue } = harness("repeatMode: always\n");

		expect(await respond("I'll probe the endpoint.")).toBe(false);
		expect(interjections).toHaveLength(1);
		const first = interjections[0];
		expect(first?.role === "custom" ? first.content : undefined).toContain("Your turn continues");
		expect(scheduleAgentContinue).not.toHaveBeenCalled();

		expect(await respond("I'll probe the endpoint.")).toBe(false);
		expect(interjections).toHaveLength(2);
		expect(scheduleAgentContinue).not.toHaveBeenCalled();
	});

	it("never re-queues a deferred reminder from the continuation it spawned, then fires on the next turn", async () => {
		const { respond, queued, scheduleAgentContinue } = harness("repeatMode: always\ninterruptMode: never\n");

		await respond("I'll probe the endpoint.");
		expect(queued).toHaveLength(1);
		expect(scheduleAgentContinue).toHaveBeenCalledTimes(1);
		// The continuation answering the reminder repeats the match: queuing again would continue forever.
		await respond("I'll probe the endpoint.");
		expect(queued).toHaveLength(0);
		expect(scheduleAgentContinue).toHaveBeenCalledTimes(1);
		await respond("Probe results look fine.");
		expect(queued).toHaveLength(1);
		expect(scheduleAgentContinue).toHaveBeenCalledTimes(2);
	});
});
