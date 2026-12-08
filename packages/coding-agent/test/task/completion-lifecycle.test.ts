import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { useSessionHarness } from "../helpers/agent-session-9";
import { executorOptions } from "../helpers/Ucodingagen10";
import { mockCreateAgentSession } from "../helpers/ucodingagen9";

const h = useSessionHarness();

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it.each([false, true])("withholds a %s structured result until its stop gate allows", async structured => {
	const manager = SessionManager.inMemory();
	let stops = 0;
	const runner = await h.extensions(pi => {
		pi.on("session_stop", () =>
			++stops === 1 ? { decision: "block", reason: "Submit the corrected result." } : undefined,
		);
	}, manager);
	const { session, mock } = h.create({
		agentKind: "sub",
		sessionManager: manager,
		extensionRunner: runner,
		tools: structured
			? [
					new YieldTool({
						cwd: h.dir.path(),
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => "*",
						settings: Settings.isolated(),
						outputSchema: {},
					}),
				]
			: [],
		mock: {
			responses: structured
				? [
						{ content: [{ type: "toolCall", name: "yield", arguments: { data: "initial" } }] },
						{ content: [{ type: "toolCall", name: "yield", arguments: { data: "corrected" } }] },
					]
				: [{ content: ["initial"] }, { content: ["corrected"] }],
		},
	});
	const id = `Gate-${structured}`;
	mockCreateAgentSession(options => {
		if (options.expectedAgentRef === null)
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: null,
				status: "running",
			});
		return session;
	});
	const result = await runSubprocess(
		executorOptions(id, {
			cwd: h.dir.path(),
			modelRegistry: h.registry,
			settings: Settings.isolated({ "task.softRequestBudget": 0, "task.completionProbe": false }),
			outputSchema: structured ? {} : undefined,
		}),
	);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("corrected");
	expect(mock.calls).toHaveLength(2);
	expect(stops).toBe(2);
});

it.each([false, true])("returns failure for an unavailable gate despite a %s structured report", async structured => {
	const manager = SessionManager.inMemory();
	const runner = await h.extensions(pi => {
		pi.on("session_stop", () => ({
			decision: "block",
			reason: "Review service unavailable",
			obligation: { id: "review", unavailable: true },
		}));
	}, manager);
	const { session } = h.create({
		agentKind: "sub",
		sessionManager: manager,
		extensionRunner: runner,
		tools: structured
			? [
					new YieldTool({
						cwd: h.dir.path(),
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => "*",
						settings: Settings.isolated(),
						outputSchema: {},
					}),
				]
			: [],
		mock: {
			responses: structured
				? [{ content: [{ type: "toolCall", name: "yield", arguments: { data: "unreviewed" } }] }]
				: [{ content: ["unreviewed"] }],
		},
	});
	const id = `Unavailable-${structured}`;
	mockCreateAgentSession(options => {
		if (options.expectedAgentRef === null)
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: null,
				status: "running",
			});
		return session;
	});
	const result = await runSubprocess(
		executorOptions(id, {
			cwd: h.dir.path(),
			modelRegistry: h.registry,
			settings: Settings.isolated({ "task.softRequestBudget": 0, "task.completionProbe": false }),
			outputSchema: structured ? {} : undefined,
		}),
	);
	expect(result.exitCode).toBe(1);
	expect(result.error).toContain("not accepted by its stop hooks");
});
