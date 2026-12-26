import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "../async/job-manager";
import { Settings } from "../config/settings";
import type { ToolSession } from "../tools";
import { BashTool } from "../tools/bash";
import { JOB_OWNER_BROKER_SOCK_ENV, JOB_OWNER_ENV, JOB_OWNER_JOBS_ROOT_ENV } from "../tools/job-owner";
import {
	collectParkedToolCalls,
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	fillParkedToolResults,
	hasRestorableTurn,
	PARKED_TOOL_CALL_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
} from "./exit-diagnostics";
import { SessionManager } from "./session-manager";

const ARGS = { command: "sleep 30" };

const pendingAssistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "toolu_repro", name: "bash", arguments: ARGS }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: Date.now(),
};

/** A persisted branch whose last turn ended parked on `job-1` rather than interrupted. */
function parkedBranch(): SessionManager {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "run the long build", timestamp: Date.now() });
	sessionManager.appendMessage(pendingAssistant);
	sessionManager.appendCustomEntry(PARKED_TOOL_CALL_CUSTOM_TYPE, {
		toolCallId: "toolu_repro",
		toolName: "bash",
		jobId: "job-1",
	});
	sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
		reason: "parked",
		kind: "normal",
		recordedAt: "2026-11-14T00:00:00.000Z",
		pendingToolCalls: [{ toolCallId: "toolu_repro", toolName: "bash" }],
	});
	return sessionManager;
}

describe("parked tool calls in exit diagnostics", () => {
	it("treats a branch ending in a parked toolCall as parked, not interrupted", () => {
		const branch = parkedBranch().getBranch();
		expect(collectParkedToolCalls(branch)).toEqual([{ toolCallId: "toolu_repro", toolName: "bash", jobId: "job-1" }]);
		expect(createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true })).toBeUndefined();
		expect(hasRestorableTurn(branch)).toBe(false);
		expect(createInterruptedToolResults(branch)).toEqual([]);
	});

	it("resumes a settled parked call with exactly one toolResult, and a second resume adds none", () => {
		const sessionManager = parkedBranch();
		// The job has not settled yet: the call stays parked and resume answers nothing.
		expect(fillParkedToolResults(sessionManager.getBranch(), new Map())).toEqual([]);
		expect(
			sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "toolResult"),
		).toBe(false);

		const settled = new Map([["job-1", { text: "build ok\n[exit code 0]", isError: false }]]);
		const firstResume = fillParkedToolResults(sessionManager.getBranch(), settled);
		expect(firstResume).toHaveLength(1);
		expect(firstResume[0]).toMatchObject({
			role: "toolResult",
			toolCallId: "toolu_repro",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "build ok\n[exit code 0]" }],
		});
		for (const result of firstResume) sessionManager.appendMessage(result);
		expect(collectPendingToolCalls(sessionManager.getBranch())).toEqual([]);
		expect(collectParkedToolCalls(sessionManager.getBranch())).toEqual([]);

		// A second resume cannot answer the same call twice.
		expect(fillParkedToolResults(sessionManager.getBranch(), settled)).toEqual([]);
	});

	it("dispose leaves a parked job running while cancelling an ordinary job in the manager", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-parked-dispose-"));
		const saved = new Map<string, string | undefined>();
		const ownerVars = [JOB_OWNER_ENV, JOB_OWNER_BROKER_SOCK_ENV, JOB_OWNER_JOBS_ROOT_ENV] as const;
		for (const key of ownerVars) saved.set(key, process.env[key]);
		let parkedPid: number | undefined;
		try {
			const owner = path.join(directory, "jobowner.sh");
			await Bun.write(
				owner,
				[
					"#!/bin/sh",
					`dir="${directory}/jobs/$$"`,
					'mkdir -p "$dir"',
					'nohup /bin/sh -c "exec $4" </dev/null >/dev/null 2>&1 &',
					"child=$!",
					'echo $child > "$dir/pid"',
					'echo "$dir"',
				].join("\n"),
			);
			await fs.chmod(owner, 0o755);
			process.env[JOB_OWNER_ENV] = owner;
			process.env[JOB_OWNER_JOBS_ROOT_ENV] = `${directory}/jobs`;

			const session = {
				cwd: directory,
				hasUI: false,
				getAgentId: () => "Main",
				getSessionId: () => "sess-parked",
				getSessionFile: () => null,
				settings: Settings.isolated({
					"launch.enabled": true,
					"bashInterceptor.enabled": false,
					"worktree.clone": false,
					shellPath: "/bin/sh",
				}),
			} as unknown as ToolSession;
			const result = await new BashTool(session).execute("call_parked", {
				command: "sleep 30",
				name: "parked",
				detached: true,
			});
			const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
			const jobDir = text.match(/^job: (.+)$/m)?.[1];
			if (!jobDir) throw new Error(`Expected job directory in result: ${text}`);
			parkedPid = Number((await Bun.file(path.join(jobDir, "pid")).text()).trim());
			expect(Number.isInteger(parkedPid) && parkedPid > 0).toBe(true);
			// The parked job is a detached owner process, alive and known to no AsyncJobManager.
			expect(() => process.kill(parkedPid!, 0)).not.toThrow();

			const manager = new AsyncJobManager({});
			let ordinaryCancelled = false;
			const started = Promise.withResolvers<void>();
			manager.register("bash", "ordinary job", async ({ signal }) => {
				started.resolve();
				const stopped = Promise.withResolvers<void>();
				const onAbort = () => {
					ordinaryCancelled = true;
					stopped.resolve();
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
				await stopped.promise;
				return "cancelled";
			});
			await started.promise;

			expect(await manager.dispose({ timeoutMs: 500 })).toBe(true);
			expect(ordinaryCancelled).toBe(true);
			// Tearing the session's job manager down did not touch the parked job.
			expect(() => process.kill(parkedPid!, 0)).not.toThrow();
		} finally {
			if (parkedPid !== undefined) {
				try {
					process.kill(parkedPid, "SIGKILL");
				} catch {}
			}
			for (const key of ownerVars) {
				const value = saved.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
