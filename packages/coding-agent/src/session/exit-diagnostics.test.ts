import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "../async/job-manager";
import { Settings } from "../config/settings";
import type { ToolSession } from "../tools";
import { BashTool } from "../tools/bash";

import { createSessionTeardown } from "../modes/session-teardown";
import { registerParkedSession } from "../tools/broker-register";
import {
	brokerSessionParked,
	claimBrokerOutcome,
	JOB_OWNER_BROKER_SOCK_ENV,
	JOB_OWNER_ENV,
	JOB_OWNER_JOBS_ROOT_ENV,
	parkBrokerJob,
	releaseParkedBrokerWait,
} from "../tools/job-owner";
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

	it("does not replay an old parked marker when a later turn reuses the same tool-call id", () => {
		const sessionManager = parkedBranch();
		const settled = new Map([["job-1", { text: "build ok\n[exit code 0]", isError: false }]]);
		const results = fillParkedToolResults(sessionManager.getBranch(), settled);
		for (const result of results) sessionManager.appendMessage(result);
		sessionManager.appendMessage({
			role: "user",
			content: "run it again",
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(pendingAssistant);
		expect(collectParkedToolCalls(sessionManager.getBranch())).toEqual([]);
		expect(fillParkedToolResults(sessionManager.getBranch(), settled)).toEqual([]);
	});

	it("still answers a parked call once when the broker already claimed the settled job", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-parked-claimed-"));
		try {
			await Bun.write(path.join(directory, "done.json"), "{}");
			await Bun.write(path.join(directory, "exit"), "0\n");
			await Bun.write(path.join(directory, "output"), "job output\n");
			const firstClaim = await claimBrokerOutcome(directory);
			const secondClaim = await claimBrokerOutcome(directory);
			expect(firstClaim).toBeDefined();
			expect(secondClaim).toBeDefined();

			const sessionManager = parkedBranch();
			const firstResume = fillParkedToolResults(
				sessionManager.getBranch(),
				new Map([["job-1", firstClaim!]]),
			);
			expect(firstResume).toHaveLength(1);
			for (const result of firstResume) sessionManager.appendMessage(result);
			expect(
				fillParkedToolResults(
					sessionManager.getBranch(),
					new Map([["job-1", secondClaim!]]),
				),
			).toEqual([]);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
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

	it("interactive park writes the tool marker and registers on teardown, and resume yields one toolResult", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-interactive-park-"));
		const saved = new Map<string, string | undefined>();
		const envVars = [
			JOB_OWNER_ENV,
			JOB_OWNER_BROKER_SOCK_ENV,
			JOB_OWNER_JOBS_ROOT_ENV,
			"OMP_TERMINAL_PARK_MARKER",
		] as const;
		for (const key of envVars) saved.set(key, process.env[key]);
		let server: ReturnType<typeof Bun.listen> | undefined;
		try {
			const owner = path.join(directory, "jobowner.sh");
			await Bun.write(
				owner,
				[
					"#!/bin/sh",
					"mode=$1; sid=$2; key=$3; cmd=$4",
					'root=$JOBS_ROOT; [ -n "$root" ] || root="$HOME/.local/state/omp-broker/jobs"',
					'dir="$root/$sid/$key"',
					'if [ "$mode" = spawn ]; then mkdir -p "$dir"; : > "$dir/output"; printf "%s\n" "$cmd" > "$dir/cmd"; printf "%s\n" "$dir"; fi',
					"exit 0",
				].join("\n"),
			);
			await fs.chmod(owner, 0o755);
			const socketPath = path.join(directory, "broker.sock");
			let registered = "";
			server = Bun.listen({
				unix: socketPath,
				socket: {
					data(socket, raw) {
						const text = raw.toString();
						registered += text;
						const id = text.trim().split(" ")[1] ?? "";
						socket.write(`OK ${id} 1\n`);
						socket.flush?.();
					},
				},
			});
			process.env[JOB_OWNER_ENV] = owner;
			process.env[JOB_OWNER_JOBS_ROOT_ENV] = path.join(directory, "jobs");
			process.env[JOB_OWNER_BROKER_SOCK_ENV] = socketPath;
			process.env.OMP_TERMINAL_PARK_MARKER = path.join(directory, "marker");

			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage({ role: "user", content: "run the long build", timestamp: Date.now() });
			sessionManager.appendMessage(pendingAssistant);
			const session = {
				cwd: directory,
				hasUI: false,
				getAgentId: () => "Main",
				getSessionId: () => "sess-interactive",
				getSessionFile: () => null,
				sessionManager,
				settings: Settings.isolated({
					"launch.enabled": true,
					"bashInterceptor.enabled": false,
					"bash.direnv": "off",
					"bash.park.enabled": true,
					"worktree.clone": false,
					shellPath: "/bin/sh",
				}),
			} as unknown as ToolSession;
			const running = new BashTool(session).execute("toolu_repro", { command: "sleep 30" }).catch(() => undefined);
			const marker = await (async () => {
				for (let attempt = 0; attempt < 200; attempt++) {
					const entry = sessionManager
						.getBranch()
						.findLast(
							candidate => candidate.type === "custom" && candidate.customType === PARKED_TOOL_CALL_CUSTOM_TYPE,
						);
					if (entry) return entry;
					await new Promise(resolve => setTimeout(resolve, 10));
				}
				throw new Error("bash did not write the parked tool marker");
			})();
			const jobDir = (marker as { data: { jobId: string; toolCallId: string } }).data.jobId;
			expect((marker as { data: { toolCallId: string } }).data.toolCallId).toBe("toolu_repro");
			expect(jobDir.startsWith(`${path.join(directory, "jobs", "sess-interactive", "toolu_repro")}.`)).toBe(true);
			expect(parkBrokerJob("sess-interactive", "toolu_repro")).toBe(true);
			expect(brokerSessionParked("sess-interactive")).toBe(true);

			let disposed = false;
			const teardown = createSessionTeardown({
				getDraftText: () => "",
				beginDispose: () => {},
				saveDraft: async () => {},
				getParkedSessionId: () => (brokerSessionParked("sess-interactive") ? "sess-interactive" : undefined),
				registerParked: async id => {
					await registerParkedSession(Bun.env, id);
				},
				disposeSession: async () => {
					disposed = true;
					releaseParkedBrokerWait("sess-interactive");
				},
			});
			await teardown();
			await running;
			expect(disposed).toBe(true);
			expect(registered).toBe("REGISTER sess-interactive\n");

			await fs.writeFile(path.join(jobDir, "output"), "build ok\n");
			await fs.writeFile(path.join(jobDir, "exit"), "0\n");
			await fs.writeFile(path.join(jobDir, "done.json"), '{"exit":0}\n');
			const resume = async () => {
				const outcome = await claimBrokerOutcome(jobDir);
				if (!outcome) return [];
				const results = fillParkedToolResults(sessionManager.getBranch(), new Map([[jobDir, outcome]]));
				for (const result of results) sessionManager.appendMessage(result);
				return results;
			};
			expect(await resume()).toHaveLength(1);
			expect(await resume()).toEqual([]);
			const toolResults = sessionManager
				.getBranch()
				.filter(entry => entry.type === "message" && entry.message.role === "toolResult");
			expect(toolResults).toHaveLength(1);
		} finally {
			server?.stop(true);
			for (const key of envVars) {
				const value = saved.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
