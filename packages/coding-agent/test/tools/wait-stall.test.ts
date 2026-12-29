import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

const MINUTE = 60_000;

function session(manager: AsyncJobManager): ToolSession {
	return {
		cwd: process.cwd(),
		settings: Settings.isolated({
			"launch.enabled": false,
			"wait.idleTimeout": "none",
			"wait.stallTimeout": "10m",
		}),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Main",
	} as unknown as ToolSession;
}

/** A running delegated task whose progress the test reports. */
async function delegated(manager: AsyncJobManager) {
	const run = Promise.withResolvers<string>();
	const reporter = Promise.withResolvers<(artifactAt?: number) => Promise<void>>();
	const id = manager.register(
		"task",
		"Hardener",
		async ({ reportProgress }) => {
			reporter.resolve(artifactAt =>
				reportProgress("running", {
					progress: [{ id: "Hardener", stage: "hardening the design", artifactAt }],
				}),
			);
			return run.promise;
		},
		{ id: "Hardener", agentId: "Hardener", ownerId: "Main" },
	);
	const report = await reporter.promise;
	await report();
	return { id, report, resolve: run.resolve };
}

async function flush(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

function start(tool: WaitTool) {
	const state: { result?: AgentToolResult<CoordinationDetails> } = {};
	const done = tool.execute("wait", {}).then(result => {
		state.result = result;
		return result;
	});
	return { state, done };
}

function text(result: AgentToolResult<CoordinationDetails> | undefined): string {
	const block = result?.content[0];
	return block?.type === "text" ? block.text : "";
}

async function advance(ms: number): Promise<void> {
	await flush();
	vi.advanceTimersByTime(ms);
	await flush();
}

describe("wait stall gate", () => {
	let manager: AsyncJobManager;

	beforeEach(() => {
		vi.useFakeTimers();
		manager = new AsyncJobManager({ onJobComplete: () => {} });
	});

	afterEach(async () => {
		vi.useRealTimers();
		await manager.dispose({ timeoutMs: 100 });
		AgentRegistry.resetGlobalForTests();
	});

	test("returns the last stage once a task produces no artifact, and refuses to block until it is inspected", async () => {
		const job = await delegated(manager);
		const caller = session(manager);
		const tool = new WaitTool(caller);

		const first = start(tool);
		await advance(10 * MINUTE - 1);
		expect(first.state.result).toBeUndefined();
		await advance(1);
		expect(text(first.state.result)).toContain("hardening the design");
		expect(text(first.state.result)).toContain(`proc://${job.id}/kill`);

		const again = start(tool);
		await flush();
		expect(text(again.state.result)).toContain("hardening the design");

		await new ProcProtocolHandler().resolve(parseInternalUrl(`proc://${job.id}`), { session: caller });
		const afterInspect = start(tool);
		await advance(10 * MINUTE - 1);
		expect(afterInspect.state.result).toBeUndefined();
		await advance(1);
		expect(text(afterInspect.state.result)).toContain("hardening the design");
		job.resolve("done");
	});

	test("cancelling the stalled task lifts the gate", async () => {
		const job = await delegated(manager);
		const caller = session(manager);
		const tool = new WaitTool(caller);
		const first = start(tool);
		await advance(10 * MINUTE);
		expect(first.state.result).toBeDefined();

		await new ProcProtocolHandler().write(parseInternalUrl(`proc://${job.id}/kill`), "", { session: caller });
		const after = await tool.execute("wait", {});
		expect(text(after)).not.toContain("hardening the design");
	});

	test("never triggers for a task that keeps producing artifacts", async () => {
		const job = await delegated(manager);
		const waiting = start(new WaitTool(session(manager)));
		for (let i = 0; i < 12; i++) {
			await advance(5 * MINUTE);
			await job.report(Date.now());
		}
		expect(waiting.state.result).toBeUndefined();
		job.resolve("measured");
		await advance(2_000);
		await waiting.done;
		expect(text(waiting.state.result)).toContain("measured");
	});
});
