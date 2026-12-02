import { describe, expect, it, vi } from "bun:test";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-session";
import type { SlashCommandResult, SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

/** The ACP/text `handle` of one session-surface spec. */
function handleOf(name: string) {
	const spec = BUILTIN_SESSION_SLASH_COMMANDS.find(candidate => candidate.name === name);
	if (!spec?.handle) throw new Error(`no ACP handle for /${name}`);
	return spec.handle;
}

async function run(name: string, args: string, session: unknown, overrides: Record<string, unknown> = {}) {
	const output = vi.fn();
	const runtime = {
		session,
		sessionManager: {},
		settings: {},
		cwd: "/work",
		output,
		refreshCommands: vi.fn(),
		reloadPlugins: vi.fn(),
		...overrides,
	} as unknown as SlashCommandRuntime;
	const result = (await handleOf(name)(
		{ name, args, text: `/${name} ${args}`.trim() },
		runtime,
	)) as SlashCommandResult;
	return { output, result };
}

const failed = { consumed: true, failed: true } as const;

describe("BUILTIN_SESSION_SLASH_COMMANDS catalog", () => {
	it("lists the session-surface commands", () => {
		expect(BUILTIN_SESSION_SLASH_COMMANDS.map(command => command.name)).toEqual([
			"todo",
			"session",
			"omp",
			"jobs",
			"usage",
			"stats",
			"changelog",
			"hotkeys",
			"tools",
			"context",
			"extensions",
			"agents",
			"git",
			"local",
			"hub",
			"branch",
			"fork",
			"tree",
			"login",
			"logout",
			"mcp",
		]);
	});

	it("registers /omp as its own command, not a /session alias", () => {
		expect(BUILTIN_SESSION_SLASH_COMMANDS.find(command => command.name === "session")?.aliases).toBeUndefined();
		expect(BUILTIN_SESSION_SLASH_COMMANDS.find(command => command.name === "omp")?.description).toBe(
			"Copy this session's ID to the clipboard",
		);
	});
});

describe("/omp text handler", () => {
	it("prints the current session id", async () => {
		const { output } = await run("omp", "", { sessionId: "sess-1" });
		expect(output).toHaveBeenCalledWith("sess-1");
	});
});

describe("/session text handler", () => {
	it("reports usage for an unknown verb", async () => {
		const { output, result } = await run("session", "bogus", {});
		expect(output).toHaveBeenCalledWith("Usage: /session [info|delete|pin [account]]");
		expect(result).toEqual(failed);
	});

	it("refuses delete while streaming", async () => {
		const { output, result } = await run("session", "delete", { isStreaming: true });
		expect(output).toHaveBeenCalledWith("Cannot delete the session while streaming.");
		expect(result).toEqual(failed);
	});

	it("refuses delete with no session file", async () => {
		const { output, result } = await run(
			"session",
			"delete",
			{ isStreaming: false },
			{
				sessionManager: { getSessionFile: () => undefined },
			},
		);
		expect(output).toHaveBeenCalledWith("No session file to delete (in-memory session).");
		expect(result).toEqual(failed);
	});

	it("reports a cancelled delete", async () => {
		const { output, result } = await run(
			"session",
			"delete",
			{ isStreaming: false, newSession: async () => false },
			{ sessionManager: { getSessionFile: () => "/x/s.jsonl" } },
		);
		expect(output).toHaveBeenCalledWith("Session deletion cancelled.");
		expect(result).toEqual(failed);
	});

	it("reports a failed new session", async () => {
		const { output, result } = await run(
			"session",
			"delete",
			{
				isStreaming: false,
				newSession: async () => {
					throw new Error("boom");
				},
			},
			{ sessionManager: { getSessionFile: () => "/x/s.jsonl" } },
		);
		expect(output).toHaveBeenCalledWith("Failed to start a new session: boom");
		expect(result).toEqual(failed);
	});

	it("reports a failed file delete after the new session started", async () => {
		const { output, result } = await run(
			"session",
			"delete",
			{ isStreaming: false, newSession: async () => true, sessionId: "s-2" },
			{
				sessionManager: {
					getSessionFile: () => "/x/s.jsonl",
					dropSession: async () => {
						throw new Error("nope");
					},
				},
			},
		);
		expect(output).toHaveBeenCalledWith("Started new session s-2, but failed to delete /x/s.jsonl: nope");
		expect(result).toEqual(failed);
	});

	it("deletes the session file and reports the successor", async () => {
		const dropSession = vi.fn(async () => {});
		const { output, result } = await run(
			"session",
			"delete",
			{ isStreaming: false, newSession: async () => true, sessionId: "s-2", sessionFile: "/x/s2.jsonl" },
			{ sessionManager: { getSessionFile: () => "/x/s.jsonl", dropSession } },
		);
		expect(dropSession).toHaveBeenCalledWith("/x/s.jsonl");
		expect(output).toHaveBeenCalledWith("Session deleted: /x/s.jsonl. New session: s-2 (/x/s2.jsonl).");
		expect(result).toBeUndefined();
	});

	it("refuses pin while streaming", async () => {
		const { output, result } = await run("session", "pin", { isStreaming: true });
		expect(output).toHaveBeenCalledWith("Cannot pin an account while the session is streaming.");
		expect(result).toBeUndefined();
	});

	it("lists the current provider's stored OAuth accounts", async () => {
		const session = {
			isStreaming: false,
			listCurrentProviderOAuthAccounts: async () => ({
				provider: "anthropic",
				accounts: [{ credentialId: 7, position: 0, email: "a@b.com", active: true }],
			}),
			modelRegistry: { authStorage: { keys: { describe: () => undefined } } },
		};
		const { output, result } = await run("session", "pin", session);
		const text = output.mock.calls[0]?.[0] as string;
		expect(text).toContain("OAuth accounts for");
		expect(text).toContain("1. ");
		expect(text).toContain("(active)");
		expect(result).toBeUndefined();
	});

	it("reports a pin that no longer resolves", async () => {
		const session = {
			isStreaming: false,
			listCurrentProviderOAuthAccounts: async () => ({
				provider: "anthropic",
				accounts: [{ credentialId: 7, position: 0, email: "a@b.com", active: false }],
			}),
			modelRegistry: { authStorage: { keys: { describe: () => undefined } } },
			pinCurrentProviderOAuthAccount: () => false,
		};
		const { output, result } = await run("session", "pin 1", session);
		const text = output.mock.calls[0]?.[0] as string;
		expect(text).toContain("is no longer available to pin.");
		expect(result).toBeUndefined();
	});

	it("pins a matched account", async () => {
		const pin = vi.fn(() => true);
		const session = {
			isStreaming: false,
			listCurrentProviderOAuthAccounts: async () => ({
				provider: "anthropic",
				accounts: [{ credentialId: 7, position: 0, email: "a@b.com", active: false }],
			}),
			modelRegistry: { authStorage: { keys: { describe: () => undefined } } },
			pinCurrentProviderOAuthAccount: pin,
		};
		const { output } = await run("session", "pin 1", session, {});
		expect(pin).toHaveBeenCalledWith(7);
		const text = output.mock.calls[0]?.[0] as string;
		expect(text).toContain("Pinned a@b.com to this session for");
	});
});

describe("/jobs text handler", () => {
	it("reports usage for an unknown verb", async () => {
		const { output, result } = await run("jobs", "bogus", {});
		expect(output).toHaveBeenCalledWith("Usage: /jobs [full|kill <id>|kill all]");
		expect(result).toEqual(failed);
	});

	it("cancels one owned running job by id", async () => {
		const cancel = vi.fn(() => true);
		const { output } = await run("jobs", "kill j1", {
			getAsyncJobSnapshot: () => ({ running: [{ id: "j1" }], recent: [] }),
			cancelAsyncJob: cancel,
		});
		expect(cancel).toHaveBeenCalledWith("j1");
		expect(output).toHaveBeenCalledWith("Cancelled background job j1.");
	});

	it("reports a missing job id", async () => {
		const { output } = await run("jobs", "kill j9", {
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
			cancelAsyncJob: vi.fn(),
		});
		expect(output).toHaveBeenCalledWith('No running background job with id "j9".');
	});

	it("cancels all running jobs", async () => {
		const { output } = await run("jobs", "kill all", {
			getAsyncJobSnapshot: () => ({ running: [{ id: "a" }, { id: "b" }], recent: [] }),
			cancelAsyncJob: () => true,
		});
		expect(output).toHaveBeenCalledWith("Cancelled 2 background jobs.");
	});

	it("reports no running jobs to cancel", async () => {
		const { output } = await run("jobs", "kill all", {
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
			cancelAsyncJob: vi.fn(),
		});
		expect(output).toHaveBeenCalledWith("No running background jobs to cancel.");
	});

	it("reports an empty job tree", async () => {
		const { output } = await run("jobs", "", { getAsyncJobTree: () => undefined });
		expect(output.mock.calls[0]?.[0]).toContain("No background jobs running.");
	});

	it("renders a running job tree", async () => {
		const session = {
			requestJobCaptions: vi.fn(),
			getAsyncJobTree: () => ({
				running: [
					{
						id: "j1",
						type: "bash",
						status: "running",
						label: "sleep 5",
						startTime: Date.now() - 5_000,
					},
				],
				recent: [],
				agents: [],
				rootId: undefined,
			}),
		};
		const { output } = await run("jobs", "", session);
		const text = output.mock.calls[0]?.[0] as string;
		expect(text).toContain("Background Jobs");
		expect(text).toContain("Running: 1");
		expect(text).toContain("[j1] bash (running)");
		expect(text).toContain("sleep 5");
	});
});

describe("/usage text handler", () => {
	it("reports usage for an unknown verb", async () => {
		const { output, result } = await run("usage", "bogus", {});
		expect(output).toHaveBeenCalledWith("Usage: /usage [show|reset [provider/credential-id|provider/active]]");
		expect(result).toEqual(failed);
	});

	it("reports no saved resets", async () => {
		const { output } = await run("usage", "reset", { listResetCredits: async () => [] });
		expect(output).toHaveBeenCalledWith("No provider accounts found. Use /login to add one.");
	});

	it("reports a failed reset-credit load", async () => {
		const { output } = await run("usage", "reset", {
			listResetCredits: async () => {
				throw new Error("offline");
			},
		});
		expect(output).toHaveBeenCalledWith("Could not load saved resets: offline");
	});
});

describe("/stats text handler", () => {
	it("reports a bad port as a usage failure", async () => {
		const { output, result } = await run("stats", "--port abc", {});
		expect(output).toHaveBeenCalledWith("Invalid port: abc");
		expect(result).toEqual(failed);
	});
});
