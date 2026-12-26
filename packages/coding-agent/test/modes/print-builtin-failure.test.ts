import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type PrintModeOptions, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";

function printSession(cwd: string, overrides: Partial<AgentSession> = {}) {
	const prompts: string[] = [];
	const session = {
		subscribe: () => () => {},
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(cwd),
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutputCommitted: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async (text: string) => {
			prompts.push(text);
		},
		getLastAssistantMessage: () => undefined,
		dispose: async () => {},
		...overrides,
	} as unknown as AgentSession;
	return { session, prompts };
}

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * A print-mode session whose prompt emits one `turn_end` reporting that the
 * model called `calledTools` — the only evidence a `/force` was honored.
 */
function forceSession(cwd: string, prompts: string[], calledTools: string[], base?: AgentSession): AgentSession {
	const baseSession = (base ?? printSession(cwd).session) as unknown as Record<string, unknown>;
	let subscriber: ((event: unknown) => void) | undefined;
	const setForced = (
		typeof baseSession.setForcedToolChoice === "function"
			? baseSession.setForcedToolChoice
			: (toolName: string) => toolName
	) as (toolName: string) => string;
	return {
		...baseSession,
		subscribe: (handler: (event: unknown) => void) => {
			subscriber = handler;
			return () => {};
		},
		prompt: async (text: string) => {
			prompts.push(text);
			subscriber?.({
				type: "turn_end",
				message: {
					role: "assistant",
					content: calledTools.map(toolName => ({ type: "toolCall", name: toolName, arguments: {} })),
				},
				toolResults: calledTools.map(toolName => ({ toolName })),
			});
		},
		setForcedToolChoice: setForced,
	} as unknown as AgentSession;
}
describe("print mode builtin exit codes", () => {
	const reauth = "/mcp reauth no-such-server-9f3a";
	const dispatches: { label: string; options: Omit<PrintModeOptions, "mode">; expected: string[]; code: number }[] = [
		{ label: "trusted reauth", options: { messages: [reauth] }, expected: [], code: 1 },
		{ label: "non-allowlisted slash input", options: { messages: ["/mcp help"] }, expected: ["/mcp help"], code: 0 },
		{ label: "merged stdin/@file reauth", options: { initialMessage: reauth }, expected: [reauth], code: 0 },
	];
	test.each(dispatches)("respects the dispatch boundary for $label", async ({ options, expected, code }) => {
		using dir = TempDir.createSync("@omp-print-builtin-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const { session, prompts } = printSession(dir.path());
		expect(await runPrintMode(session, { mode: "text", ...options })).toBe(code);
		expect(prompts).toEqual(expected);
		if (code === 1) expect(stderr.join("")).toContain("not found");
		else expect(stderr.join("")).not.toMatch(/not found|\/mcp list/);
	});

	test("prints the answer of a builtin-started turn (/retry)", async () => {
		using dir = TempDir.createSync("@omp-print-retry-");
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
			stdout.push(String(chunk));
			if (typeof callback === "function") callback(null);
			return true;
		});
		const answer = {
			role: "assistant",
			content: [{ type: "text", text: "retried answer" }],
			stopReason: "stop",
			timestamp: 1,
		} as AssistantMessage;
		const { session, prompts } = printSession(dir.path(), {
			retry: async () => true,
			getLastAssistantMessage: () => answer,
		});
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry"] })).toBe(0);
		expect(prompts).toEqual([]);
		expect(stdout.join("")).toContain("retried answer");
	});

<<<<<<< HEAD
	/** A print session whose prompt emits one `turn_end` reporting that the model called `calledTools`. */
	function forceSession(cwd: string, calledTools: string[], forcedTools: string[]) {
		let subscriber: ((event: unknown) => void) | undefined;
		const base = printSession(cwd, {
			subscribe: ((handler: (event: unknown) => void) => {
				subscriber = handler;
				return () => {};
			}) as unknown as AgentSession["subscribe"],
			setForcedToolChoice: ((toolName: string) => {
				if (toolName === "unknown_tool") throw new Error(`Tool "${toolName}" is not currently active.`);
				forcedTools.push(toolName);
				return toolName;
			}) as AgentSession["setForcedToolChoice"],
		});
		const basePrompt = base.session.prompt.bind(base.session);
		base.session.prompt = (async (text: string, promptOptions?: Parameters<AgentSession["prompt"]>[1]) => {
			const result = await basePrompt(text, promptOptions);
			subscriber?.({
				type: "turn_end",
				message: { role: "assistant", content: [] },
				toolResults: calledTools.map(toolName => ({ toolName })),
			});
			return result;
		}) as AgentSession["prompt"];
		return base;
	}

	test("dispatches /force <tool> <prompt> and forwards the prompt residual", async () => {
		using dir = TempDir.createSync("@omp-print-force-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const forcedTools: string[] = [];
		const honored = forceSession(dir.path(), ["audit_repo_branches"], forcedTools);
		expect(
			await runPrintMode(honored.session, {
				mode: "text",
				messages: ["/force audit_repo_branches please audit the repo"],
			}),
		).toBe(0);
		expect(forcedTools).toEqual(["audit_repo_branches"]);
		expect(honored.prompts).toEqual(["please audit the repo"]);

		forcedTools.length = 0;
		const refused = forceSession(dir.path(), [], forcedTools);
		expect(
			await runPrintMode(refused.session, { mode: "text", messages: ["/force unknown_tool please audit the repo"] }),
		).toBe(1);
		expect(forcedTools).toEqual([]);
		expect(refused.prompts).toEqual([]);
	});

	test("exits 1 when the forced tool never runs, so an unhonored force is never success", async () => {
		using dir = TempDir.createSync("@omp-print-force-unhonored-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const { session } = forceSession(dir.path(), ["read", "bash"], []);
		expect(await runPrintMode(session, { mode: "text", messages: ["/force checksum compute the blake3"] })).toBe(1);
		expect(stderr.join("")).toContain(
			"Error: /force checksum: the model did not call it this turn (called: read, bash).",
		);
=======
	test("dispatches /force <tool> <prompt> in print mode and forwards the prompt residual", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-print-force-"));
		const stderrLines: string[] = [];
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderrLines.push(String(chunk));
			return true;
		}) as never);
		const { session: basePrintSession, prompts } = printSession(cwd);
		const forcedTools: string[] = [];
		const session = {
			...basePrintSession,
			setForcedToolChoice: (toolName: string) => {
				if (toolName === "unknown_tool") throw new Error(`Tool "${toolName}" is not currently active.`);
				forcedTools.push(toolName);
				return toolName;
			},
		} as unknown as AgentSession;

		try {
			// The turn called the forced tool: the force held.
			const honored = forceSession(cwd, prompts, ["audit_repo_branches"], session);
			const ok = await runPrintMode(honored, {
				mode: "text",
				messages: ["/force audit_repo_branches please audit zachbornheimer/librarian"],
			});
			expect(ok).toBe(0);
			expect(forcedTools).toEqual(["audit_repo_branches"]);
			expect(prompts).toEqual(["please audit zachbornheimer/librarian"]);

			forcedTools.length = 0;
			prompts.length = 0;
			const failed = await runPrintMode(session, {
				mode: "text",
				messages: ["/force unknown_tool please audit zachbornheimer/librarian"],
			});
			expect(failed).toBe(1);
			expect(forcedTools).toEqual([]);
			expect(prompts).toEqual([]);
		} finally {
			stderrSpy.mockRestore();
			vi.restoreAllMocks();
			await removeWithRetries(cwd);
		}
	});

	test("exits 1 when the forced tool never runs, so an unhonored force is never success", async () => {
		// A model or gateway may drop the named tool choice without erroring: the
		// builtin then prints "Next turn forced to use X." and the turn runs other
		// tools. Automation must not read that as a forced run.
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-print-force-unhonored-"));
		const stderrLines: string[] = [];
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderrLines.push(String(chunk));
			return true;
		}) as never);
		const prompts: string[] = [];
		const session = forceSession(cwd, prompts, ["read", "bash"]);

		try {
			const exit = await runPrintMode(session, {
				mode: "text",
				messages: ["/force checksum compute the blake3 of probe.txt"],
			});
			expect(exit).toBe(1);
			expect(stderrLines.join("")).toContain(
				"Error: /force checksum: the model did not call it this turn (called: read, bash).",
			);
		} finally {
			stderrSpy.mockRestore();
			vi.restoreAllMocks();
			await removeWithRetries(cwd);
		}
>>>>>>> 5532d40c6141e783199aef4ac0666fe1f3b5b45f
	});
});
