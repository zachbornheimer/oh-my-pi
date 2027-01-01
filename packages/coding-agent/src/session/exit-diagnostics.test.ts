import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	SESSION_EXIT_CUSTOM_TYPE,
} from "./exit-diagnostics";
import { SessionManager } from "./session-manager";

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
const assistant = (...ids: string[]): AssistantMessage => ({
	role: "assistant",
	content: ids.map(id => ({ type: "toolCall", id, name: "bash", arguments: { command: "make", park: true } })),
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude",
	usage: { ...zero, cost: { ...zero, total: 0 } },
	stopReason: "toolUse",
	timestamp: Date.now(),
});

/** A turn whose process exited under `ids`, the first of them handed to a detached owner. */
function exitedUnder(...ids: string[]) {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "build", timestamp: Date.now() });
	manager.appendMessage(assistant(...ids));
	manager.appendCustomEntry("parked_tool_call", { toolCallId: ids[0], jobDir: "/jobs/s/k" });
	manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
		reason: "quit",
		kind: "normal",
		recordedAt: new Date().toISOString(),
		pendingToolCalls: ids.map(toolCallId => ({ toolCallId, toolName: "bash" })),
	});
	return manager;
}

describe("exit recovery of a call a detached owner still runs", () => {
	it("leaves the turn open instead of closing it as interrupted", () => {
		const branch = exitedUnder("call_1").getBranch();
		expect(createInterruptedTurnAbortMessage(branch)).toBeUndefined();
		expect(createInterruptedToolResults(branch)).toEqual([]);
		expect(hasRestorableTurn(branch)).toBe(false);
	});

	it("still closes a turn whose batch holds another call: only a sole call can be reattached", () => {
		const branch = exitedUnder("call_1", "call_2").getBranch();
		expect(createInterruptedTurnAbortMessage(branch)?.stopReason).toBe("aborted");
		expect(createInterruptedToolResults(branch).map(result => result.toolCallId)).toEqual(["call_1", "call_2"]);
	});

	it("answers a fork's copy of the call, which the parent session still owns", () => {
		const results = createInterruptedToolResults(exitedUnder("call_1").getBranch(), "fork");
		expect(results.map(result => result.toolCallId)).toEqual(["call_1"]);
	});

	it("closes the turn once a later user prompt moved past the parked call", () => {
		const manager = exitedUnder("call_1");
		manager.appendMessage({ role: "user", content: "never mind", timestamp: Date.now() });
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "sighup",
			kind: "signal",
			recordedAt: new Date().toISOString(),
		});
		expect(createInterruptedTurnAbortMessage(manager.getBranch())?.stopReason).toBe("aborted");
		expect(hasRestorableTurn(manager.getBranch())).toBe(true);
	});
});
