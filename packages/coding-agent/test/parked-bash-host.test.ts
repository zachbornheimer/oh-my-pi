/**
 * Host-driven detached bash: a long-declared call (`timeout: 0`, `timeout > 60`, or `async: true`)
 * runs under the job owner when the session can hibernate, so a parking session can exit and answer
 * the call from the next process.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { useSessionHarness } from "./helpers/agent-session-9";

const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

interface BashHost {
	manager: AsyncJobManager;
	toolSession: ToolSession;
	bash: AgentTool;
}

describe("parked bash host", () => {
	const harness = useSessionHarness();

	/** A session over `sessionManager`'s transcript as `--resume` builds it, its model answering from `responses`. */
	function open(
		sessionManager: SessionManager,
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
	) {
		const created = harness.create({
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
		});
		created.session.subscribe(() => {});
		return created;
	}

	const toolSessionWith = (extra: Partial<ToolSession>): ToolSession => ({
		cwd: harness.dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...extra,
	});

	/** A bash tool plus the manager and tool session it shares with its AgentSession. */
	function bashHost(sessionManager: SessionManager): BashHost {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({
			hasUI: true,
			settings: Settings.isolated({ "launch.enabled": false, "bash.direnv": "off" }),
			getSessionId: () => sessionManager.getSessionId(),
			getAgentId: () => "main",
			asyncJobManager: manager,
		});
		const bash = new BashTool(toolSession);
		return { manager, toolSession, bash: bash as AgentTool };
	}

	/**
	 * A job owner with the real one's directory layout, whose command runs once in its own process group.
	 * `use` gets a host factory bound to the real job owner and a marker file.
	 */
	async function withJobOwner(
		use: (ctx: { cwd: string; jobs: string; hostFor: (sessionManager: SessionManager) => BashHost }) => Promise<void>,
	) {
		const cwd = harness.dir.path();
		const owner = harness.dir.join("jobowner.sh");
		const jobs = harness.dir.join("jobs");
		await Bun.write(
			owner,
			`#!/bin/bash
set -m
dir="$(dirname "$0")/jobs/$2/$3"
mkdir -p "$dir"
(/bin/bash -c "$4" >"$dir/output" 2>&1; echo $? >"$dir/exit"; echo '{}' >"$dir/done.json") </dev/null >/dev/null 2>&1 &
echo $! >"$dir/pid"
echo "$dir"
`,
		);
		fs.chmodSync(owner, 0o755);
		const saved = [Bun.env.OMP_JOBOWNER, Bun.env.OMP_TERMINAL_PARK_MARKER];
		Bun.env.OMP_JOBOWNER = owner;
		Bun.env.OMP_TERMINAL_PARK_MARKER = harness.dir.join("marker");
		try {
			await use({ cwd, jobs, hostFor: bashHost });
		} finally {
			for (const [index, name] of ["OMP_JOBOWNER", "OMP_TERMINAL_PARK_MARKER"].entries()) {
				if (saved[index] === undefined) delete Bun.env[name];
				else Bun.env[name] = saved[index];
			}
			await releaseShellSessions(cwd);
		}
	}

	async function until<T>(read: () => T | undefined): Promise<T> {
		for (;;) {
			const value = read();
			if (value) return value;
			await new Promise<void>(resolve => setImmediate(resolve));
		}
	}

	const gated = "echo ran >>runs; while [ ! -f go ]; do sleep 0.05; done; echo gated-output";

	it("parks a timeout: 0 call with no park flag and answers it once after resume, running it once", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => ({
				content: [{ type: "toolCall", id: "call_park", name: "bash", arguments: { command: gated, timeout: 0 } }],
			});
			const { session } = open(first, [firstHost.bash], [() => parkedCall()], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			});
			expect(fs.existsSync(path.join(jobs, first.getSessionId(), tool.toolCallId))).toBe(true);
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			expect(session.parkTool(tool.toolCallId)).toBe(false);
			await session.dispose();
			await running;

			await Bun.write(path.join(cwd, "go"), "");
			const secondManager = await SessionManager.open(first.getSessionFile()!);
			const secondHost = hostFor(secondManager);
			const seen: string[] = [];
			const second = open(
				secondManager,
				[secondHost.bash],
				[
					context => {
						seen.push(JSON.stringify(context.messages));
						return reply("built");
					},
				],
				secondHost.toolSession,
			);
			const resumed = second.session.resumeParkedTool();
			expect(resumed).toBeDefined();
			await resumed;
			await second.session.waitForIdle();
			const results = second.session.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
				);
			expect(results.map(result => result.toolCallId)).toEqual(["call_park"]);
			expect(results[0]!.isError).toBe(false);
			expect(results[0]!.content).toEqual([{ type: "text", text: "gated-output\n" }]);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toContain("gated-output");
			const runs = await Bun.file(path.join(cwd, "runs")).text();
			expect(runs).toBe("ran\n");
		});
	});
});
