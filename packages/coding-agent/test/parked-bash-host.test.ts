/**
 * Host-driven detached bash: a long-declared call (`timeout: 0` or `timeout > 60`) runs under the
 * job owner when the session can hibernate, so a parking session can exit and answer the call from
 * the next process.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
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
import { awaitParkedBash } from "../src/tools/parked-bash";
import { WaitTool } from "../src/tools/wait";
import { useSessionHarness } from "./helpers/agent-session-9";

const reply = (text: string): MockResponse => ({
	content: [text],
	stopReason: "stop",
});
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
			agent: {
				getToolContext: toolCall => (toolCall ? ({ toolCall } as AgentToolContext) : undefined),
			},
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
	function bashHost(sessionManager: SessionManager, settings: Record<string, unknown> = {}): BashHost {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({
			hasUI: true,
			settings: Settings.isolated({
				"launch.enabled": false,
				"bash.direnv": "off",
				...settings,
			}),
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
		use: (ctx: {
			cwd: string;
			jobs: string;
			hostFor: (sessionManager: SessionManager, settings?: Record<string, unknown>) => BashHost;
		}) => Promise<void>,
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
(DIR="$dir" SID="$2" KEY="$3" CMD="$4" JOBS_ROOT="$(dirname "$0")/jobs" /bin/bash -c "$4" >"$dir/output" 2>&1; echo $? >"$dir/exit"; echo '{}' >"$dir/done.json") </dev/null >/dev/null 2>&1 &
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
				content: [
					{
						type: "toolCall",
						id: "call_park",
						name: "bash",
						arguments: { command: gated, timeout: 0 },
					},
				],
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
				.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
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
					{
						type: "toolCall",
						id: "call_slow",
						name: "bash",
						arguments: { command: gated, timeout: 0 },
					},
					{
						type: "toolCall",
						id: "call_fast",
						name: "bash",
						arguments: { command: "echo fast-output" },
					},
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
					{
						type: "toolCall",
						id: "call_bg",
						name: "bash",
						arguments: { command: gated, timeout: 120 },
					},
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

	it("resumes a parked wait with launch enabled after the job already settled", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const firstWait = new WaitTool(firstHost.toolSession);
			const batch = (): MockResponse => ({
				content: [
					{
						type: "toolCall",
						id: "call_bg",
						name: "bash",
						arguments: { command: gated, timeout: 120 },
					},
					{ type: "toolCall", id: "call_wait", name: "wait", arguments: {} },
				],
			});
			const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(50);
			try {
				const { session } = open(first, [firstHost.bash, firstWait as AgentTool], [batch], firstHost.toolSession);
				const running = session.prompt("build").catch(() => {});
				const tool = await until(() => {
					if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
					return resultsOf(session).some(result => result.toolCallId === "call_bg")
						? session.parkableTool()
						: undefined;
				}, "the backgrounded call to become parkable");
				expect(session.parkTool(tool.toolCallId)).toBe(true);
				await session.dispose();
				await running;

				// The job finishes before the resumed process starts its wait.
				await Bun.write(path.join(cwd, "go"), "");
				const jobRoot = path.join(jobs, first.getSessionId());
				await until(
					() =>
						fs.existsSync(jobRoot) && Array.from(new Bun.Glob("*/done.json").scanSync(jobRoot)).length > 0
							? true
							: undefined,
					"the job to finish before resume",
				);
				const secondManager = await SessionManager.open(first.getSessionFile()!);
				const secondHost = hostFor(secondManager, { "launch.enabled": true });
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
				const waitResults = results.filter(result => result.toolCallId === "call_wait");
				expect(waitResults).toHaveLength(1);
				expect(textOf(waitResults[0]!)).toContain("gated-output");
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("bounds live updates for a chatty detached call while returning its output", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const lengths: number[] = [];
			const command =
				'i=0; while [ $i -lt 3000 ]; do echo "line-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; i=$((i+1)); done';
			const result = await host.bash.execute("call_big", { command, timeout: 0 }, undefined, update => {
				const text = (update.content[0] as { text?: string } | undefined)?.text ?? "";
				lengths.push(text.length);
			});
			expect(lengths.length).toBeGreaterThan(0);
			expect(Math.max(...lengths)).toBeLessThanOrEqual(50 * 1024);
			expect(textOf(result)).toContain("line-2999-");
		});
	});

	it("keeps raw secrets out of a detached job's live widget", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const context = {
				toolSecrets: {
					sanitizeText: (text: string) => text.replaceAll("hunter2", "[redacted]"),
					transformResult: (result: unknown) => result,
				},
			} as unknown as AgentToolContext;
			await Bun.write(path.join(cwd, "secret.txt"), "hunter2\n");
			// The command text itself must stay secret-free, or a redacted command runs outside the owner.
			const command = "cat secret.txt; while [ ! -f go ]; do sleep 0.05; done; echo done";
			const running = host.bash.execute("call_secret", { command, timeout: 0 }, undefined, undefined, context);
			const text = await until(() => {
				const job = host.manager.getActiveJobs().find(entry => entry.detached?.dir);
				if (!job?.widgetInputs) return undefined;
				const source = job.widgetInputs
					.sources()
					.map(tap => tap.read(0).text)
					.join("");
				return source.includes("hunter2") || source.includes("[redacted]") ? source : undefined;
			}, "the live widget to show output");
			expect(text).toContain("[redacted]");
			expect(text).not.toContain("hunter2");
			await Bun.write(path.join(cwd, "go"), "");
			await running;
		});
	});

	it("clears a detached call's state directory when aborted and after resume", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const stateDirs = () =>
				new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-parked-shell-")));
			const before = stateDirs();
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const abort = new AbortController();
			const running = firstHost.bash
				.execute("call_abort", { command: gated, timeout: 0 }, abort.signal)
				.catch(() => undefined);
			await until(() => (fs.existsSync(path.join(cwd, "runs")) ? true : undefined), "the command to start");
			abort.abort();
			await running;
			expect([...stateDirs()].filter(name => !before.has(name))).toEqual([]);

			const parked = SessionManager.create(cwd, harness.dir.join("sessions-resume"));
			const parkedHost = hostFor(parked);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(parked, [parkedHost.bash], [parkedCall], parkedHost.toolSession);
			const parkedRunning = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			});
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			await session.dispose();
			await parkedRunning;
			await Bun.write(path.join(cwd, "go"), "");
			const secondManager = await SessionManager.open(parked.getSessionFile()!);
			const secondHost = hostFor(secondManager);
			const second = open(secondManager, [secondHost.bash], [() => reply("done")], secondHost.toolSession);
			const resumed = second.session.resumeParkedTool();
			expect(resumed).toBeDefined();
			await resumed;
			await second.session.waitForIdle();
			expect([...stateDirs()].filter(name => !before.has(name))).toEqual([]);
		});
	});

	it("keeps a multibyte character split across output polls intact", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-parked-unicode-"));
		try {
			fs.writeFileSync(path.join(dir, "pid"), `${process.pid}\n`);
			const bytes = Buffer.from("é");
			fs.writeFileSync(path.join(dir, "output"), bytes.subarray(0, 1));
			const chunks: string[] = [];
			const outcome = awaitParkedBash({
				sessionId: "unicode-session",
				toolCallId: "call-u",
				dir,
				handedOff: true,
				onOutput: chunk => chunks.push(chunk),
			});
			await new Promise(resolve => setTimeout(resolve, 100));
			fs.appendFileSync(path.join(dir, "output"), bytes.subarray(1));
			fs.writeFileSync(path.join(dir, "done.json"), "{}");
			fs.writeFileSync(path.join(dir, "exit"), "0\n");
			expect(await outcome).toBe("done");
			expect(chunks.join("")).toBe("é");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Esc during a resumed call cancels its detached job and returns promptly", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(first, [firstHost.bash], [parkedCall], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			});
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			await session.dispose();
			await running;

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
			await until(() => (secondHost.manager.getActiveJobs().some(job => job.detached?.dir) ? true : undefined));
			const aborted = await Promise.race([
				second.session.abort().then(() => "returned" as const),
				new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 3000)),
			]);
			expect(aborted).toBe("returned");
			await resumed;
			expect(secondHost.manager.getActiveJobs().filter(job => job.status === "running")).toHaveLength(0);
			expect(secondHost.manager.getActiveJobs().find(job => job.detached?.dir)?.status).toBe("cancelled");
			expect(seen).toHaveLength(0);
			const result = resultsOf(second.session).find(entry => entry.toolCallId === "call_park");
			expect(result).toBeDefined();
			expect(result!.isError).toBe(true);
		});
	});

	it("a resumed session can park again while the resumed job runs", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(first, [firstHost.bash], [parkedCall], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			});
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			await session.dispose();
			await running;

			const secondManager = await SessionManager.open(first.getSessionFile()!);
			const secondHost = hostFor(secondManager);
			const second = open(secondManager, [secondHost.bash], [() => reply("done")], secondHost.toolSession);
			const resumed = second.session.resumeParkedTool();
			expect(resumed).toBeDefined();
			await until(() => (secondHost.manager.getActiveJobs().some(job => job.detached?.dir) ? true : undefined));
			const reparked = second.session.parkableTool();
			expect(reparked).toBeDefined();
			expect(second.session.parkTool(reparked!.toolCallId)).toBe(true);
			expect(second.session.hasDetachedTool).toBe(true);
			const disposed = await Promise.race([
				second.session.dispose().then(() => "returned" as const),
				new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 3000)),
			]);
			expect(disposed).toBe("returned");
			await Bun.write(path.join(cwd, "go"), "");
			await resumed;
		});
	});

	it("an interrupted parked call ends the turn once with every result before one aborted assistant message", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const batch = (): MockResponse => ({
				content: [
					{
						type: "toolCall",
						id: "call_kill",
						name: "bash",
						arguments: {
							command: "echo started >>k; while [ ! -f killgo ]; do sleep 0.05; done; kill -TERM $$",
							timeout: 0,
						},
					},
					{
						type: "toolCall",
						id: "call_ok",
						name: "bash",
						arguments: {
							command: "echo started >>o; while [ ! -f okgo ]; do sleep 0.05; done; echo ok-output",
							timeout: 0,
						},
					},
				],
			});
			const { session } = open(first, [firstHost.bash], [batch], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "k")) || !fs.existsSync(path.join(cwd, "o"))) return undefined;
				return session.parkableTool();
			});
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			await session.dispose();
			await running;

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
			await until(() => {
				const active = secondHost.manager.getActiveJobs().filter(job => job.detached?.dir);
				return active.length === 2 ? true : undefined;
			});
			await Bun.write(path.join(cwd, "killgo"), "");
			await Bun.write(path.join(cwd, "okgo"), "");
			await resumed;
			await second.session.waitForIdle();
			const results = resultsOf(second.session);
			expect(results.map(result => result.toolCallId)).toEqual(["call_kill", "call_ok"]);
			expect(results.find(result => result.toolCallId === "call_kill")!.isError).toBe(true);
			expect(textOf(results.find(result => result.toolCallId === "call_ok")!)).toContain("ok-output");
			const branch = second.session.sessionManager.getBranch();
			const lastResultIndex = branch.findLastIndex(
				entry => entry.type === "message" && entry.message.role === "toolResult",
			);
			const after = branch
				.slice(lastResultIndex + 1)
				.filter(entry => entry.type === "message" && entry.message.role === "assistant");
			expect(after).toHaveLength(1);
			expect((after[0] as { message: { stopReason?: string } }).message.stopReason).toBe("aborted");
			expect(seen).toHaveLength(0);
		});
	});

	it("parks and resumes a turn that ended after a call auto-backgrounded, and the job wakes the model", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const bgCall = (): MockResponse => toolCall("call_bg", "bash", { command: gated, timeout: 120 });
			const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(50);
			try {
				const { session } = open(
					first,
					[firstHost.bash],
					[bgCall, () => reply("I started it")],
					firstHost.toolSession,
				);
				await session.prompt("build");
				await session.waitForIdle();
				expect(resultsOf(session).some(result => result.toolCallId === "call_bg")).toBe(true);
				const tool = await until(() => {
					if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
					return session.parkableTool();
				});
				expect(tool).toBeDefined();
				expect(session.parkTool(tool.toolCallId)).toBe(true);
				await session.dispose();

				await Bun.write(path.join(cwd, "go"), "");
				const secondManager = await SessionManager.open(first.getSessionFile()!);
				const secondHost = hostFor(secondManager, { "launch.enabled": true });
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
				await until(() => (seen.length > 0 ? true : undefined), "the finished job to wake the model");
				await second.session.waitForIdle();
				expect(seen.join("\n")).toContain("gated-output");
				const results = resultsOf(second.session);
				expect(textOf(results.find(result => result.toolCallId === "call_bg")!)).toContain("backgrounded");
				expect(textOf(results.find(result => result.toolCallId === "call_bg")!)).not.toBe("[aborted]");
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("resumes a background job after the reply was aborted with Esc", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const bgCall = (): MockResponse => toolCall("call_bg", "bash", { command: gated, timeout: 120 });
			let replying = false;
			const slowReply = (): MockResponse => {
				replying = true;
				return { ...reply("writing a reply"), delayMs: 2000 };
			};
			const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(50);
			try {
				const { session } = open(first, [firstHost.bash], [bgCall, slowReply], firstHost.toolSession);
				const running = session.prompt("build").catch(() => {});
				await until(
					() => (replying && fs.existsSync(path.join(cwd, "runs")) ? true : undefined),
					"the reply to start with the job running",
				);
				await session.abort();
				await running;
				await session.waitForIdle();
				const tool = await until(() => session.parkableTool(), "the aborted reply to allow parking");
				expect(session.parkTool(tool.toolCallId)).toBe(true);
				await session.dispose();

				await Bun.write(path.join(cwd, "go"), "");
				const secondManager = await SessionManager.open(first.getSessionFile()!);
				const secondHost = hostFor(secondManager, { "launch.enabled": true });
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
				await until(() => (seen.length > 0 ? true : undefined), "the finished job to wake the model");
				await second.session.waitForIdle();
				expect(seen.join("\n")).toContain("gated-output");
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("does not allow parking while the model is still replying after a backgrounded call", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const bgCall = (): MockResponse => toolCall("call_bg", "bash", { command: gated, timeout: 120 });
			const slowReply = (): MockResponse => ({
				...reply("still thinking"),
				delayMs: 600,
			});
			const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(50);
			try {
				const { session } = open(manager, [host.bash], [bgCall, slowReply], host.toolSession);
				const running = session.prompt("build");
				await until(() => {
					const job = host.manager.getActiveJobs().find(entry => entry.detached?.dir);
					return job && fs.existsSync(path.join(cwd, "runs")) ? true : undefined;
				}, "the backgrounded call to be running");
				// The call has answered; the model is writing its reply and the job is still running.
				await until(() => (session.isStreaming ? true : undefined), "the reply to start");
				expect(session.parkableTool()).toBeUndefined();
				await running;
				await session.waitForIdle();
				expect(session.isStreaming).toBe(false);
				expect(session.parkableTool()).toBeDefined();
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("does not report a long call's output twice when a wait shares its batch", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const firstWait = new WaitTool(firstHost.toolSession);
			const batch = (): MockResponse => ({
				content: [
					{
						type: "toolCall",
						id: "call_long",
						name: "bash",
						arguments: { command: gated, timeout: 0 },
					},
					{ type: "toolCall", id: "call_wait", name: "wait", arguments: {} },
				],
			});
			const { session } = open(first, [firstHost.bash, firstWait as AgentTool], [batch], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			}, "the batch to become parkable");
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
			expect(results.map(result => result.toolCallId)).toEqual(["call_long", "call_wait"]);
			expect(textOf(results.find(result => result.toolCallId === "call_long")!)).toBe("gated-output\n");
			expect(textOf(results.find(result => result.toolCallId === "call_wait")!)).not.toContain("gated-output");
		});
	});

	it("adds nothing of its own to a detached call's output or heredoc", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const noclobber = await host.bash.execute("call_noclobber", { command: "set -C; printf ok", timeout: 0 });
			expect(textOf(noclobber)).toBe("ok");
			await host.bash.execute("call_heredoc", { command: "cat >body <<EOF\nline", timeout: 0 });
			expect(fs.readFileSync(path.join(cwd, "body"), "utf8")).toBe("line\n");
			expect(fs.existsSync(path.join(jobs, manager.getSessionId()))).toBe(true);
		});
	});

	it("keeps a detached call's export when a sourced script replaces the EXIT trap", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			await Bun.write(path.join(cwd, "setup.sh"), "trap 'true' EXIT\n");
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const change = (): MockResponse =>
				toolCall("call_change", "bash", {
					command: ". ./setup.sh; export OMP_PARKED_VAR=hello",
					timeout: 0,
				});
			const probe = (): MockResponse =>
				toolCall("call_probe", "bash", {
					command: "printf '|%s|' \"$OMP_PARKED_VAR\"",
				});
			const { session } = open(manager, [host.bash], [change, probe, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			expect(textOf(resultsOf(session).find(entry => entry.toolCallId === "call_probe")!)).toContain("|hello|");
			expect(fs.existsSync(path.join(jobs, manager.getSessionId()))).toBe(true);
		});
	});
	it("keeps a detached foreground call's export but not its cd for the next bash call, live and after resume", async () => {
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
			// Every call starts in the session cwd, as on the ordinary path; only exports persist.
			expect(textOf(liveProbe!).split("\n")[0]).toBe(cwd);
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
			expect(textOf(resumedProbe!).split("\n")[0]).toBe(cwd);
			expect(textOf(resumedProbe!)).toContain("|hello|");
		});
	});

	it("offers no park while a subagent or an embedded-shell job runs", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const registry = new AgentRegistry();
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(first, [firstHost.bash], [() => parkedCall()], firstHost.toolSession, registry);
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

	it("a detached call sees the session's exported variables and does not leak job owner variables", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const exported = (): MockResponse =>
				toolCall("call_env1", "bash", {
					command: "export DIR=session-dir; export OMP_KEEP=session-keep",
				});
			const probe = (): MockResponse =>
				toolCall("call_env2", "bash", {
					command: `printf 'dir=%s keep=%s\\n' "$DIR" "$OMP_KEEP"; export OMP_MARK=changed`,
					timeout: 0,
				});
			const after = (): MockResponse =>
				toolCall("call_env3", "bash", {
					command: `printf 'dir=%s keep=%s mark=%s key=%s' "$DIR" "$OMP_KEEP" "$OMP_MARK" "$KEY"`,
				});
			const { session } = open(
				manager,
				[host.bash],
				[exported, probe, after, () => reply("done")],
				host.toolSession,
			);
			await session.prompt("run");
			await session.waitForIdle();
			const results = resultsOf(session);
			expect(textOf(results.find(result => result.toolCallId === "call_env2")!)).toBe(
				"dir=session-dir keep=session-keep\n",
			);
			expect(textOf(results.find(result => result.toolCallId === "call_env3")!)).toBe(
				"dir=session-dir keep=session-keep mark=changed key=",
			);
		});
	});

	it("a detached auto-backgrounded job finishing later does not move later calls' cwd", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			let windows = 0;
			const promote = vi
				.spyOn(autoBackground, "resolveAutoBackgroundWaitMs")
				.mockImplementation(() => (windows++ === 0 ? 50 : 300_000));
			try {
				const started = await host.bash.execute("call_bg", {
					command:
						"mkdir -p late; cd late; export OMP_LATE=1; echo started >> started; while [ ! -f go ]; do sleep 0.05; done; echo finished",
					timeout: 120,
				} as never);
				expect(textOf(started)).toContain("backgrounded");
				await until(
					() => (fs.existsSync(path.join(cwd, "late", "started")) ? true : undefined),
					"the job to start",
				);
				const during = await host.bash.execute("call_pwd", {
					command: "pwd",
				} as never);
				expect(textOf(during)).toBe(`${cwd}\n`);
				await Bun.write(path.join(cwd, "late", "go"), "");
				const job = host.manager.getActiveJobs().find(entry => entry.detached);
				expect(job).toBeDefined();
				await job!.promise;
				const after = await host.bash.execute("call_after", {
					command: `pwd; printf '|%s' "$OMP_LATE"`,
				} as never);
				expect(textOf(after)).toBe(`${cwd}\n|1`);
			} finally {
				promote.mockRestore();
			}
		});
	});

	it("reports a failed detached set -euo pipefail command as failed", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const failed = (): MockResponse =>
				toolCall("call_fail", "bash", {
					command: 'set -euo pipefail\ncp -r "$UNSET_DIR/a" /nonexistent',
					timeout: 0,
				});
			const { session } = open(manager, [host.bash], [failed, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_fail");
			expect(result).toBeDefined();
			expect(result!.isError).toBe(true);
			expect(textOf(result!)).toContain("exit code 1");
		});
	});

	it("a long call sees the session shell's unexported variables and set/shopt options", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const setState = (): MockResponse =>
				toolCall("call_set", "bash", {
					command: "IFS=,; X=unexported; Y=exported; export Y; set -o pipefail; shopt -s extglob",
				});
			const probe = (): MockResponse =>
				toolCall("call_long", "bash", {
					command:
						`printf 'X=%-10s Y=%-8s pipe=%s ext=%s' "$X" "$Y" ` +
						`"$(set -o | awk '/^pipefail/{print $2}')" "$(shopt -q extglob && echo on || echo off)"`,
					timeout: 0,
				});
			const { session } = open(manager, [host.bash], [setState, probe, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_long");
			expect(result).toBeDefined();
			expect(result!.isError).toBe(false);
			expect(textOf(result!)).toBe("X=unexported Y=exported pipe=on ext=on");
		});
	});

	it("runs a long call the ordinary way when the session shell setting cannot be carried", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const setState = (): MockResponse => toolCall("call_set", "bash", { command: "set -o xtrace; X=kept" });
			const probe = (): MockResponse =>
				toolCall("call_long", "bash", {
					command: `printf 'X=%s\\n' "$X"`,
					timeout: 0,
				});
			const { session } = open(manager, [host.bash], [setState, probe, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_long");
			expect(result).toBeDefined();
			expect(textOf(result!)).toContain("X=kept");
			expect(textOf(result!)).toContain("printf");
			expect(textOf(result!)).toContain("+ ");
			// The ordinary call's trace holds only the command, not the detached wrapper's own lines.
			expect(textOf(result!)).not.toContain("__omp_parked_save");
			expect(textOf(result!)).not.toContain("baseline.env");
		});
	});

	it("runs a command that sets its own trap the ordinary way, so its exit status and cleanup are its own", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const call = (): MockResponse =>
				toolCall("call_trap", "bash", {
					command: "(trap 'rc=$?; echo cleanup-ran; exit $rc' EXIT; false)",
					timeout: 0,
				});
			const { session } = open(manager, [host.bash], [call, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			const result = resultsOf(session).find(entry => entry.toolCallId === "call_trap");
			expect(result!.isError).toBe(true);
			expect(textOf(result!)).toContain("cleanup-ran");
			expect(fs.existsSync(path.join(jobs, manager.getSessionId()))).toBe(false);
		});
	});

	it("keeps a command with a background job in the session shell, whatever quoting precedes it", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const result = await host.bash.execute("call_bg_heredoc", {
				command: "cat <<'EOF'\nit's here\nEOF\n(sleep 1; echo later >>marks) & echo main",
				timeout: 0,
			});
			expect(textOf(result)).toContain("main");
			expect(fs.existsSync(path.join(jobs, manager.getSessionId()))).toBe(false);
			await until(() => (fs.existsSync(path.join(cwd, "marks")) ? true : undefined), "the later step");
		});
	});

	it("runs a long call the ordinary way when the session shell has a trap", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const setTrap = (): MockResponse => toolCall("call_set", "bash", { command: "trap 'echo got-usr1' USR1" });
			const probe = (): MockResponse => toolCall("call_long", "bash", { command: "printf ok", timeout: 0 });
			const { session } = open(manager, [host.bash], [setTrap, probe, () => reply("done")], host.toolSession);
			await session.prompt("run");
			await session.waitForIdle();
			expect(textOf(resultsOf(session).find(entry => entry.toolCallId === "call_long")!)).toBe("ok");
			expect(fs.existsSync(path.join(jobs, manager.getSessionId()))).toBe(false);
		});
	});

	it("runs every step of a compound background job in a long-declared call", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const manager = SessionManager.create(cwd, harness.dir.join("sessions"));
			const host = hostFor(manager);
			const marks = path.join(cwd, "marks");
			const result = await host.bash.execute("call_bg_compound", {
				command: "(echo first >>marks; sleep 2; echo second >>marks) & echo main",
				timeout: 0,
			});
			const output = textOf(result);
			expect(output.startsWith("main\n")).toBe(true);
			expect(output).toContain("Still running");
			expect(fs.readFileSync(marks, "utf8")).toBe("first\n");
			await until(
				() => (fs.readFileSync(marks, "utf8").includes("second") ? true : undefined),
				"the background job's later step to run",
			);
			expect(fs.readFileSync(marks, "utf8")).toBe("first\nsecond\n");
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

	it("does not create a fake job from a late IRC record queued after parking", async () => {
		await withJobOwner(async ({ cwd, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const parkedCall = (): MockResponse => toolCall("call_park", "bash", { command: gated, timeout: 0 });
			const { session } = open(first, [firstHost.bash], [() => parkedCall()], firstHost.toolSession);
			const running = session.prompt("build").catch(() => {});
			const tool = await until(() => {
				if (!fs.existsSync(path.join(cwd, "runs"))) return undefined;
				return session.parkableTool();
			}, "the call to become parkable");
			expect(session.parkTool(tool.toolCallId)).toBe(true);
			// The peer message arrives after parking, before this process exits.
			await session.deliverIrcMessage({
				id: "irc-late-1",
				from: "PeerAgent",
				to: "main",
				body: "LATE_RECORD_AFTER_PARK",
				ts: Date.now(),
			});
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
			const detached = secondHost.manager.getActiveJobs().filter(job => job.detached);
			expect(detached.map(job => job.detached!.toolCallId)).toEqual(["call_park"]);
			for (const job of detached) expect(job.detached!.dir).not.toBe("");
			await resumed;
			await second.session.waitForIdle();
			const results = resultsOf(second.session);
			expect(results.map(result => result.toolCallId)).toEqual(["call_park"]);
			expect(textOf(results[0]!)).toBe("gated-output\n");
			expect(seen.join("\n")).toContain("LATE_RECORD_AFTER_PARK");
		});
	});

	it("runs a call with no long declaration in the embedded shell as before", async () => {
		await withJobOwner(async ({ cwd, jobs, hostFor }) => {
			const first = SessionManager.create(cwd, harness.dir.join("sessions"));
			const firstHost = hostFor(first);
			const plain = (): MockResponse =>
				toolCall("call_plain", "bash", {
					command: "printf '%s' embedded-output",
				});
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
