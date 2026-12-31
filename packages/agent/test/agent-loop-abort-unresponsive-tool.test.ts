import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

describe("abort while a tool ignores its signal", () => {
	it("keeps waiting for a tool that bounds its own cancellation", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const cleaning: AgentTool = {
			name: "cleaning",
			label: "Cleaning",
			description: "settles only after its own cleanup",
			parameters: type({}),
			awaitOnAbort: true,
			async execute() {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "cleaned up" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: "cleaning", arguments: {} }] }],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [cleaning] };
		const config: AgentLoopConfig = { model: mock.model, convertToLlm: messages => messages as Message[] };
		const controller = new AbortController();
		const stream = agentLoop([createUserMessage("go")], context, config, controller.signal, mock.stream);

		await started.promise;
		vi.useFakeTimers();
		try {
			controller.abort();
			vi.advanceTimersByTime(60_000);
		} finally {
			vi.useRealTimers();
		}
		release.resolve();

		const results = (await stream.result()).filter(message => message.role === "toolResult");
		expect(JSON.stringify(results[0]?.content)).toContain("cleaned up");
	});
	it("ends the run and reports the call as possibly still running", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let lateUpdate: (() => void) | undefined;
		const stuck: AgentTool = {
			name: "stuck",
			label: "Stuck",
			description: "never settles until released",
			parameters: type({}),
			async execute(_id, _params, _signal, onUpdate) {
				lateUpdate = () => onUpdate?.({ content: [{ type: "text", text: "late" }], details: {} });
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "finished" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: "stuck", arguments: {} }] }, { content: ["unreached"] }],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [stuck] };
		const onDetachedToolUpdate = vi.fn();
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: messages => messages as Message[],
			onDetachedToolUpdate,
		};
		const controller = new AbortController();
		const stream = agentLoop([createUserMessage("go")], context, config, controller.signal, mock.stream);
		const events: AgentEvent[] = [];
		const drained = (async () => {
			for await (const event of stream) events.push(event);
		})();

		await started.promise;
		vi.useFakeTimers();
		try {
			controller.abort();
			vi.advanceTimersByTime(60_000);
			await drained;
		} finally {
			vi.useRealTimers();
		}
		lateUpdate?.();
		release.resolve();

		const results = (await stream.result()).filter(message => message.role === "toolResult");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(JSON.stringify(results[0].content)).toContain("may still be running");
		expect(events.filter(event => event.type === "tool_execution_update")).toHaveLength(0);
		expect(onDetachedToolUpdate).not.toHaveBeenCalled();
		const last = (await stream.result()).at(-1);
		expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
		expect(JSON.stringify(last)).not.toContain("unreached");
	});
});
