import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	abortedToolCallTail,
	conversationEnd,
	failedTurnStart,
	retryableAssistantTurnEnd,
	toolReplayStart,
} from "./turn-transcript-tail";

function assistant(stopReason: string, content: AssistantMessage["content"] = []): AgentMessage {
	return { role: "assistant", stopReason, content, timestamp: 1 } as unknown as AgentMessage;
}

function toolResult(toolCallId: string, isError: boolean, source?: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		isError,
		details: source === undefined ? undefined : { __synthetic: true, source },
	} as unknown as AgentMessage;
}
function toolCall(id: string): AssistantMessage["content"][number] {
	return { type: "toolCall", id, name: "probe", arguments: {} } as AssistantMessage["content"][number];
}

describe("transcript tail facts", () => {
	it("ends the conversation before a trailing excluded row", () => {
		const messages = [
			assistant("stop", [{ type: "text", text: "done" }]),
			{ role: "custom", excludeFromContext: true } as AgentMessage,
		];
		expect(conversationEnd(messages)).toBe(1);
	});

	it("resolves a failed turn back over the synthetic results paired with its calls", () => {
		const failed = assistant("error", [toolCall("call-1")]);
		const synthetic = {
			role: "toolResult",
			toolCallId: "call-1",
			isError: true,
			details: { __synthetic: true },
		} as AgentMessage;
		const messages = [failed, synthetic];
		expect(failedTurnStart(messages, 1)).toBe(0);
		expect(retryableAssistantTurnEnd(messages)).toBe(1);
	});

	it("names a replayable failed tool batch and refuses a skipped one", () => {
		const anchor = assistant("toolUse", [toolCall("call-1")]);
		const failed = toolResult("call-1", true);
		expect(toolReplayStart([anchor, failed])).toBe(1);
		expect(toolReplayStart([anchor, toolResult("call-1", true, "assistant_stop_skipped")])).toBeUndefined();
	});

	it("sees an aborted tool-call tail and ignores a settled stop", () => {
		const failed = assistant("aborted", [toolCall("call-1")]);
		const synthetic = {
			role: "toolResult",
			toolCallId: "call-1",
			isError: true,
			details: { __synthetic: true },
		} as AgentMessage;
		expect(abortedToolCallTail([failed, synthetic])).toBe(true);
		expect(abortedToolCallTail([assistant("stop", [{ type: "text", text: "done" }])])).toBe(false);
	});
});
