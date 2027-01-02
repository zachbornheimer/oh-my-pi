/**
 * Host-driven detached bash: a long-declared call (`timeout: 0` or `timeout > 60`) runs under the
 * job owner when the session can hibernate, so a parking session can exit and answer the call from
 * the next process.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "../src/async";
import * as autoBackground from "../src/async/auto-background";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { AgentRegistry } from "../src/registry/agent-registry";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { WaitTool } from "../src/tools/wait";
import { useSessionHarness } from "./helpers/agent-session-9";

const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });
const toolCall = (id: string, name: string, args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", id, name, arguments: args }],
});
const resultsOf = (session: { sessionManager: SessionManager }) =>
	session.sessionManager
		.getBranch()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.map(block => (block.type === "text" ? (block.text ?? "") : "")).join("\n");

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
		agentRegistry?: AgentRegistry,
	) {
		const created = harness.create({
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
			...(agentRegistry ? { agentRegistry } : {}),
			// Production hands each call its batch context (earlier calls, steering); mirror it here.
			agent: { getToolContext: toolCall => (toolCall ? ({ toolCall } as AgentToolContext) : undefined) },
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

	async function until<T>(read: () => T | undefined, label = "condition"): Promise<T> {
		const deadline = Date.now() + 4000;
		for (;;) {
			const value = read();
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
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

	it("parks a batch with one finished sibling, keeping exactly one result per call after resume", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const batch = (): MockResponse => ({
				content: [
					{ type: "toolCall", id: "call_slow", name: "bash", arguments: { command: gated, timeout: 0 } },
					{ type: "toolCall", id: "call_fast", name: "bash", arguments: { command: "echo fast-output" } },
				],
			});
			const { session } = open(first, [firstHost.bash], [() => batch()], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			});
			expect(session.parkTool(tool.toolCallId)).toBe(true);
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
						return reply("done");
					},
				],
				secondHost.toolSession,
			);
			const resumed = second.session.resumeParkedTool();
			expect(resumed).toBeDefined();
			await resumed;
			await second.session.waitForIdle();
			const results = resultsOf(second.session);
			expect(results.map(result => result.toolCallId)).toEqual(["call_fast", "call_slow"]);
			expect(results.find(result => result.toolCallId === "call_fast")!.content).toEqual([
				{ type: "text", text: "fast-output\n" },
			]);
			expect(results.find(result => result.toolCallId === "call_slow")!.content).toEqual([
				{ type: "text", text: "gated-output\n" },
			]);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toContain("fast-output");
			expect(seen[0]).toContain("gated-output");
		});
	});

	it("parks a timeout: 120 call that auto-backgrounds and its wait, answering the wait after resume", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const firstWait = new WaitTool(firstHost.toolSession);
			const batch = (): MockResponse => ({
				content: [
					{ type: "toolCall", id: "call_bg", name: "bash", arguments: { command: gated, timeout: 120 } },
					{ type: "toolCall", id: "call_wait", name: "wait", arguments: {} },
				],
			});
			const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(50);
			try {
				const { session } = open(
					first,
					[firstHost.bash, firstWait as AgentTool],
					[() => batch()],
					firstHost.toolSession,
				);
				const running = session.prompt("build").catch(() => {});
				const tool = await until(() => {
					if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
					const backgrounded = resultsOf(session).some(result => result.toolCallId === "call_bg");
					return backgrounded ? session.parkableTool() : undefined;
				}, "the backgrounded call to become parkable");
				expect(session.parkTool(tool.toolCallId)).toBe(true);
				await session.dispose();
				await running;

				await Bun.write(path.join(cwd, "go"), "");
				const secondManager = await SessionManager.open(first.getSessionFile()!);
				const secondHost = hostFor(secondManager);
				const secondWait = new WaitTool(secondHost.toolSession);
				const second = open(
					secondManager,
					[secondHost.bash, secondWait as AgentTool],
					[() => reply("done")],
					secondHost.toolSession,
				);
				const resumed = second.session.resumeParkedTool();
				expect(resumed).toBeDefined();
				await resumed;
				await second.session.waitForIdle();
				const results = resultsOf(second.session);
				expect(results.filter(result => result.toolCallId === "call_wait")).toHaveLength(1);
				const waitResult = results.find(result => result.toolCallId === "call_wait")!;
				expect(waitResult.isError).toBe(false);
				expect(textOf(waitResult)).toContain("gated-output");
				expect(await Bun.file(path.join(cwd, "runs")).text()).toBe("ran\n");
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("shows a detached foreground call's cd and export to the next bash call, live and after resume", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const sub = "inner";
			const probe = "pwd; printf '|%s|' \"$OMP_PARKED_VAR\"";
			const changeCall = (): MockResponse =>
				toolCall("call_change", "bash", {
					command: `mkdir -p ${sub}; cd ${sub}; export OMP_PARKED_VAR=hello`,
					timeout: 0,
				});
			const probeCall = (): MockResponse => toolCall("call_probe", "bash", { command: probe });

			const live = SessionManager.create(cwd, harness.dir.join("sessions-live"));
			const liveHost = hostFor(live);
			const { session: liveSession } = open(
				live,
				[liveHost.bash],
				[changeCall, probeCall, () => reply("done")],
				liveHost.toolSession,
			);
			await liveSession.prompt("start");
			await liveSession.waitForIdle();
			const liveProbe = resultsOf(liveSession).find(result => result.toolCallId === "call_probe");
			expect(liveProbe).toBeDefined();
			expect(textOf(liveProbe!)).toContain(sub);
			expect(textOf(liveProbe!)).toContain("|hello|");

			const parked = SessionManager.create(cwd, harness.dir.join("sessions-resume"));
			const parkedHost = hostFor(parked);
			const changing = `mkdir -p ${sub}; cd ${sub}; export OMP_PARKED_VAR=hello; echo started >> changed; while [ ! -f go ]; do sleep 0.05; done; echo finished`;
			const { session: parkedSession } = open(
				parked,
				[parkedHost.bash],
				[() => toolCall("call_change", "bash", { command: changing, timeout: 0 })],
				parkedHost.toolSession,
			);
			const running = parkedSession.prompt("start").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, sub, "changed"))) return undefined;
				return parkedSession.parkableTool();
			});
			expect(parkedSession.parkTool(tool.toolCallId)).toBe(true);
			await parkedSession.dispose();
			await running;

			await Bun.write(path.join(cwd, sub, "go"), "");
			const resumedManager = await SessionManager.open(parked.getSessionFile()!);
			const resumedHost = hostFor(resumedManager);
			const { session: resumed } = open(
				resumedManager,
				[resumedHost.bash],
				[probeCall, () => reply("done")],
				resumedHost.toolSession,
			);
			const resume = resumed.resumeParkedTool();
			expect(resume).toBeDefined();
			await resume;
			await resumed.waitForIdle();
			const resumedProbe = resultsOf(resumed).find(result => result.toolCallId === "call_probe");
			expect(resumedProbe).toBeDefined();
			expect(textOf(resumedProbe!)).toContain(sub);
			expect(textOf(resumedProbe!)).toContain("|hello|");
		});
	});

	it("offers no park while a subagent or an embedded-shell job runs", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const registry = new AgentRegistry();
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse =>
				toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(
				first,
				[firstHost.bash],
				[() => parkedCall()],
				firstHost.toolSession,
				registry,
			);
			const running = session.prompt("build").catch(() => {});
			await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return firstHost.manager.getActiveJobs().some(job => job.detached?.dir) ? true : undefined;
			});

			const helper = registry.register({
				id: "Helper",
				displayName: "Helper",
				kind: "sub",
				parentId: "main",
				session: null,
				status: "running",
			});
			expect(session.parkableTool()).toBeUndefined();
			registry.unregister(helper.id);

			const pending = Promise.withResolvers<string>();
			firstHost.manager.register("bash", "embedded work", () => pending.promise, { ownerId: "someone-else" });
			expect(session.parkableTool()).toBeUndefined();
			pending.resolve("done");

			const tool = await until(() => session.parkableTool());
			expect(tool).toBeDefined();
			await session.abort();
			await running;
		});
	});

	it("reports a failed detached set -euo pipefail command as failed", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const failed = (): MockResponse =>
				toolCall("call_fail", "bash", { command: 'set -euo pipefail\ncp -r "$UNSET_DIR/a" /nonexistent', timeout: 0 });
			const { session } = open(manager, [host.bash], [failed, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_fail");
			expect(result).toBeDefined();
			expect(result!.isError).toBe(true);
			expect(textOf(result!)).toContain("exit code 1");
		});
	});

	it("runs a detached call in the embedded shell with its bash 5 features and utilities", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const command = [
				"v=abc",
				"declare -A m=([k]=v5)",
				"mapfile -t lines <<< $'one\\ntwo'",
				`printf "%s %s %s\\n" "\${v^^}" "\${m[k]}" "\${lines[1]}"`,
				"printf 'sponged\\n' | sponge",
			].join("\n");
			const call = (): MockResponse => toolCall("call_shell", "bash", { command, timeout: 0 });
			const { session } = open(manager, [host.bash], [call, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_shell");
			expect(result).toBeDefined();
			expect(result!.isError).toBe(false);
			expect(textOf(result!)).toBe("ABC v5 two\nsponged\n");
		});
	});

	it("does not let a queued IRC record block parking and delivers it after resume", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(first, [firstHost.bash], [() => parkedCall()], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			await until(() => (fs.existsSync(path.join(cwd, "runs")) ? true : undefined), "the command to start");
			// A hook queued a record shortly after the prompt: it is model input for a later turn, not work
			// this process must stay alive for.
			const delivered = await session.deliverIrcMessage({
				id: "irc-hook-1",
				from: "PeerAgent",
				to: "main",
				body: "HOOK_RECORD_AFTER_RESUME",
				ts: Date.now(),
			});
			expect(delivered).toBe("injected");
			const tool = await until(() => session.parkableTool(), "the queued IRC record not to block parking");
			expect(session.parkTool(tool.toolCallId)).toBe(true);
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
			const results = resultsOf(second.session);
			expect(results.find(result => result.toolCallId === "call_park")?.content).toEqual([
				{ type: "text", text: "gated-output\n" },
			]);
			expect(seen.length).toBeGreaterThan(0);
			expect(seen.join("\n")).toContain("HOOK_RECORD_AFTER_RESUME");
		});
	});

	it("runs a call with no long declaration in the embedded shell as before", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const plain = (): MockResponse =>
				toolCall("call_plain", "bash", { command: "printf '%s' embedded-output" });
			const { session } = open(first, [firstHost.bash], [plain, () => reply("done")], firstHost.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_plain");
			expect(result).toBeDefined();
			expect(textOf(result!)).toBe("embedded-output");
			expect(fs.existsSync(path.join(jobs, first.getSessionId()))).toBe(false);
			expect(firstHost.manager.getActiveJobs()).toHaveLength(0);
		});
	});
});
