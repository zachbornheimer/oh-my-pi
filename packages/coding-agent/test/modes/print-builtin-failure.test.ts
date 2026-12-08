import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type PrintModeOptions, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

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
function forceSession(base: AgentSession, prompts: string[], calledTools: string[]): AgentSession {
	const baseSession = base as unknown as Record<string, unknown>;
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
				message: { role: "assistant", content: [] },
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

	test("dispatches /force <tool> <prompt> in print mode and forwards the prompt residual", async () => {
		using dir = TempDir.createSync("@omp-print-force-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const forcedTools: string[] = [];
		const { session, prompts } = printSession(dir.path(), {
			setForcedToolChoice: (toolName: string) => {
				if (toolName === "unknown_tool") throw new Error(`Tool "${toolName}" is not currently active.`);
				forcedTools.push(toolName);
				return toolName;
			},
		});

		// The turn called the forced tool: the force held.
		const honored = forceSession(session, prompts, ["audit_repo_branches"]);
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
	});

	test("exits 1 when the forced tool never runs, so an unhonored force is never success", async () => {
		// A model or gateway may drop the named tool choice without erroring: the
		// builtin then prints "Next turn forced to use X." and the turn runs other
		// tools. Automation must not read that as a forced run.
		using dir = TempDir.createSync("@omp-print-force-unhonored-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const { session, prompts } = printSession(dir.path());
		const unhonored = forceSession(session, prompts, ["read", "bash"]);

		const exit = await runPrintMode(unhonored, {
			mode: "text",
			messages: ["/force checksum compute the blake3 of probe.txt"],
		});
		expect(exit).toBe(1);
		expect(stderr.join("")).toContain(
			"Error: /force checksum: the model did not call it this turn (called: read, bash).",
		);
	});
});
