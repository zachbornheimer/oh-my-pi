import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { AgentSessionEvent } from "../src/session/agent-session";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function createHarness() {
	const frames: object[] = [];
	let accepted = true;
	const session = { isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, isRunActive: false };
	const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
		completionAccepted: () => accepted,
	});
	return {
		frames,
		results,
		setAccepted(value: boolean) {
			accepted = value;
		},
	};
}

async function flushFrames(): Promise<void> {
	for (let hop = 0; hop < 2; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

function assistant(): AgentMessage {
	return { ...createAssistantMessage(""), model: "claude-sonnet-4-5", content: [] };
}

const start: AgentSessionEvent = { type: "agent_start" };
const end: AgentSessionEvent = { type: "agent_end", messages: [assistant()] };

describe("RpcPromptResults completion acceptance", () => {
	test("reports a rejected terminal assistant run as prompt_result error", async () => {
		const { frames, results, setAccepted } = createHarness();
		const ticket = results.begin("req_incomplete");
		results.observe(start);
		setAccepted(false);
		results.observe(end);
		results.settle(ticket);
		await flushFrames();
		expect(frames).toEqual([
			{
				type: "prompt_result",
				id: "req_incomplete",
				agentInvoked: true,
				status: "error",
				error: { message: "Completion was not accepted", retryable: false },
				sessionSettled: true,
			},
		]);
	});
});
