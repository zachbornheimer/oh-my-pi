import { describe, expect, it, vi } from "bun:test";
import type { AgentEvent, AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Rule } from "../capability/rule";
import { TtsrManager } from "../export/ttsr";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "./ttsr-coordinator";

function setup(interruptMode: "never" | "always" = "never") {
	const guard: Rule = {
		name: "bridge-guard",
		path: "/tmp/bridge-guard.md",
		content: "Do not emit FORBIDDEN",
		condition: ["FORBIDDEN"],
		scope: ["tool"],
		_source: { provider: "test", providerName: "test", path: "/tmp/bridge-guard.md", level: "project" },
	};
	const manager = new TtsrManager({ interruptMode });
	manager.addRule(guard);
	const host = {
		agent: { state: { tools: [], messages: [] }, abort: vi.fn() },
		sessionManager: { getCwd: () => "/tmp", appendTtsrInjection: vi.fn() },
		emitSessionEvent: vi.fn(async () => undefined),
		promptGeneration: () => 0,
	} as unknown as TtsrCoordinatorHost;
	return { coordinator: new TtsrCoordinator(host, manager), manager, host, guard };
}
const tool = { name: "shell" } as AgentTool;
const result: AgentToolResult = { content: [{ type: "text", text: "original result" }], details: { exitCode: 0 } };

describe("TTSR bridged tool delivery contract", () => {
	it("checks final arguments without streaming deltas and blocks interrupting calls immediately", async () => {
		const { coordinator, manager, host } = setup("always");
		const decision = await coordinator.beforeBridgedToolCall("call", tool, { command: "FORBIDDEN" });
		expect(decision?.block).toBe(true);
		expect(decision?.reason).toContain("TTSR matched rule: bridge-guard");
		expect(decision?.reason).toContain("Do not emit FORBIDDEN");
		expect(manager.getInjectedRuleNames()).toEqual(["bridge-guard"]);
		expect(coordinator.abortPending).toBe(false);
		expect(host.agent.abort).not.toHaveBeenCalled();
		expect(await coordinator.beforeBridgedToolCall("retry", tool, { command: "FORBIDDEN" })).toBeUndefined();
	});

	it("retains a bridged reminder across turn end and consumes it exactly once on delivery", async () => {
		const { coordinator, manager } = setup();
		expect(await coordinator.beforeBridgedToolCall("call", tool, { command: "FORBIDDEN" })).toBeUndefined();
		expect(manager.getInjectedRuleNames()).toEqual([]);
		coordinator.onTurnEnd();
		const delivered = coordinator.afterBridgedToolCall("call", result);
		expect(delivered?.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Do not emit FORBIDDEN"),
		});
		expect(delivered?.content.slice(1)).toEqual(result.content);
		expect(delivered?.details).toBe(result.details);
		expect(result.content).toEqual([{ type: "text", text: "original result" }]);
		expect(manager.getInjectedRuleNames()).toEqual(["bridge-guard"]);
		expect(coordinator.afterBridgedToolCall("call", result)).toBeUndefined();
	});

	it("uses the passive context sink without rewriting a tool result", async () => {
		const { coordinator } = setup();
		await coordinator.beforeBridgedToolCall("call", tool, "FORBIDDEN");
		const addAdditionalContext = vi.fn();
		const context = { addAdditionalContext } as unknown as Parameters<TtsrCoordinator["afterBridgedToolCall"]>[2];
		expect(coordinator.afterBridgedToolCall("call", result, context)).toBeUndefined();
		expect(addAdditionalContext).toHaveBeenCalledWith(expect.stringContaining("Do not emit FORBIDDEN"));
		expect(result.content).toEqual([{ type: "text", text: "original result" }]);
	});

	it("cancels an undelivered reminder without consuming the rule", async () => {
		const { coordinator, manager } = setup();
		await coordinator.beforeBridgedToolCall("cancelled", tool, "FORBIDDEN");
		coordinator.cancelBridgedToolCall("cancelled");
		expect(coordinator.afterBridgedToolCall("cancelled", result)).toBeUndefined();
		expect(manager.getInjectedRuleNames()).toEqual([]);
		await coordinator.beforeBridgedToolCall("next", tool, "FORBIDDEN");
		expect(coordinator.afterBridgedToolCall("next", result)?.content[0]).toMatchObject({
			text: expect.stringContaining("Do not emit FORBIDDEN"),
		});
	});

	it("does not leak raw argument buffers from a completed bridge into the next call", async () => {
		const { coordinator, host } = setup("always");
		expect(await coordinator.beforeBridgedToolCall("call", tool, "FOR")).toBeUndefined();
		expect(await coordinator.beforeBridgedToolCall("call", tool, "BIDDEN")).toBeUndefined();
		expect(host.emitSessionEvent).not.toHaveBeenCalled();
	});

	it("ignores unrelated agent events when no manager is installed", async () => {
		const { host } = setup();
		const coordinator = new TtsrCoordinator(host, undefined);
		expect(await coordinator.checkMessageUpdate({ type: "turn_end" } as AgentEvent)).toBe(false);
		expect(await coordinator.beforeBridgedToolCall("call", tool, "FORBIDDEN")).toBeUndefined();
		expect(coordinator.afterBridgedToolCall("call", result)).toBeUndefined();
	});
});
