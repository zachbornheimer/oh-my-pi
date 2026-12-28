/**
 * An auto-backgrounded tool call is an omp job under the id the call was told (`tc_N`): a bare `wait` lists it,
 * and `wait { job_id }` blocks for that job alone and returns its result.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type ExtensionJobHost,
	startExtensionJob,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/async-jobs";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

function textOf(result: AgentToolResult<CoordinationDetails>): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

function setup() {
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const settings = Settings.isolated({ "launch.enabled": false });
	const tool = new WaitTool({
		cwd: process.cwd(),
		settings,
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Main",
	} as unknown as ToolSession);
	/** Backgrounds a call as an extension's `tool_call` does; `resolve` settles it. */
	const background = (id: string, ownerId = "Main") => {
		const run = Promise.withResolvers<string>();
		const host: ExtensionJobHost = { manager, ownerId, settings, sessionManager: { saveArtifact: async () => "0" } };
		const jobId = startExtensionJob(host, `tool_call omp/${id}`, () => run.promise, { id });
		return { jobId, resolve: run.resolve };
	};
	const wait = (params: { job_id?: string } = {}) => tool.execute("call", params);
	return { manager, background, wait };
}

/** Lets settled-job bookkeeping and the wait's own continuations run under fake timers. */
async function flush(ms = 0) {
	for (let i = 0; i < 20; i++) await Promise.resolve();
	vi.advanceTimersByTime(ms);
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	AgentRegistry.resetGlobalForTests();
});

describe("wait and auto-backgrounded tool calls", () => {
	test("a bare wait lists a running tool-call job with its id and status", async () => {
		const { background, wait } = setup();
		expect(background("tc_4").jobId).toBe("tc_4");
		const pending = wait();
		await flush(5_000);
		const result = await pending;
		expect(result.details?.jobs).toMatchObject([{ id: "tc_4", status: "running" }]);
		expect(textOf(result)).toContain("tc_4");
	});

	test("a named wait ignores other jobs and returns the named job's result when it settles", async () => {
		const { background, wait } = setup();
		const search = background("tc_4");
		const retain = background("tc_5");
		let done = false;
		const pending = wait({ job_id: "tc_5" }).then(result => {
			done = true;
			return result;
		});
		search.resolve("search findings");
		await flush(60 * 60_000);
		expect(done).toBe(false);
		retain.resolve("retained memory 42");
		await flush(5_000);
		const result = await pending;
		expect(result.details?.jobs).toMatchObject([{ id: "tc_5", status: "completed" }]);
		expect(textOf(result)).toContain("retained memory 42");
		expect(textOf(result)).not.toContain("search findings");
	});

	test("a named wait on a job that already settled returns its result at once", async () => {
		const { manager, background, wait } = setup();
		const job = background("tc_3");
		background("tc_4");
		job.resolve("transcript turns 50-59");
		await manager.getJob("tc_3")?.promise;
		expect(textOf(await wait({ job_id: "tc_3" }))).toContain("transcript turns 50-59");
		expect(textOf(await wait({ job_id: "tc_3" }))).toContain("tc_3");
	});

	test("a name that is not one of the caller's jobs is refused without blocking", async () => {
		const { background, wait } = setup();
		background("tc_1");
		background("tc_9", "Other");
		for (const job_id of ["tc_404", "tc_9"]) {
			const result = await wait({ job_id });
			expect(textOf(result)).toContain(`No job \`${job_id}\``);
			expect(result.details?.jobs).toEqual([]);
		}
	});
});
