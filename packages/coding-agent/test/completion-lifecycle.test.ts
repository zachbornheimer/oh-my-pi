import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import * as path from "node:path";
import type { SessionStopEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	COMPLETION_HOOK_TIMEOUT_MS,
	testSetCompletionHookTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/completion-hooks";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
afterEach(() => {
	testSetCompletionHookTimeoutMs(COMPLETION_HOOK_TIMEOUT_MS);
	vi.restoreAllMocks();
});

const BROKEN_EXTENSION = "const twice = 1;\nconst twice = 2;\nexport default () => {};";

it.each([
	["releases", "loads with only a session_stop handler", `export default pi => pi.on("session_stop", () => {});`],
	["releases", "loads without any stop handler", "export default () => {};"],
	["keeps", "still fails to load", BROKEN_EXTENSION],
	["keeps", "is no longer loaded at all", undefined],
] as const)("%s the extension-load obligation when a resumed session's extension %s", async (verdict, _, repaired) => {
	const manager = SessionManager.inMemory();
	const cwd = h.dir.path();
	const file = path.join(cwd, "gate.ts");
	const turn = async (source: string | undefined) => {
		if (source !== undefined) await Bun.write(file, source);
		const loaded = await loadExtensions(source === undefined ? [] : [file], cwd);
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, manager, h.registry);
		const { session } = h.create({ extensionRunner: runner, sessionManager: manager });
		await session.prompt("Finish");
		await session.waitForIdle();
		return session.stopObligations;
	};
	const owed = [{ issuer: `${file}#stop:0`, id: "extension-load", status: "paused" }];
	expect(await turn(BROKEN_EXTENSION)).toMatchObject(owed);
	expect(await turn(repaired)).toMatchObject(verdict === "releases" ? [] : owed);
});

it("does not accept a blocked answer when its corrective turn cannot dispatch", async () => {
	const manager = SessionManager.inMemory();
	const runner = await h.extensions(pi => {
		pi.register({ on: "stop", hook: () => ({ decision: "block", message: "Required correction" }) });
	}, manager);
	const { session, agent, mock } = h.create({ agentKind: "sub", extensionRunner: runner, sessionManager: manager });
	const dispatch = agent.prompt.bind(agent);
	let calls = 0;
	vi.spyOn(agent, "prompt").mockImplementation((...args) => {
		if (++calls > 1) throw new Error("correction dispatch unavailable");
		return Reflect.apply(dispatch, agent, args);
	});
	await session.prompt("Finish");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(1);
	expect(session.completionAccepted).toBe(false);
	expect(session.stopObligations).toMatchObject([{ status: "pending" }]);
});
it.each(["main", "sub"] as const)("runs corrections before accepting a %s completion", async agentKind => {
	const manager = SessionManager.inMemory();
	const ends: boolean[] = [];
	let stops = 0;
	const runner = await h.extensions(pi => {
		pi.register({
			on: "stop",
			hook: () =>
				++stops === 1 ? { decision: "block", message: "Correct the missing result." } : { decision: "allow" },
		});
	}, manager);
	const { session, mock } = h.create({ agentKind, extensionRunner: runner, sessionManager: manager });
	session.subscribe(event => {
		if (event.type === "agent_end") ends.push(session.completionAccepted);
	});
	await session.prompt("Finish the task");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(2);
	expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("Correct the missing result.");
	expect(stops).toBe(2);
	expect(session.stopObligations).toEqual([]);
	expect(ends).toEqual([true]);
});

it("pauses an unchanged refusal without accepting the final answer", async () => {
	const manager = SessionManager.inMemory();
	const runner = await h.extensions(pi => {
		pi.on("session_stop", () => ({ decision: "block", reason: "Required evidence is missing." }));
	}, manager);
	const { session, mock } = h.create({ extensionRunner: runner, sessionManager: manager });
	await session.prompt("Finish");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(3);
	expect(session.completionAccepted).toBe(false);
	expect(session.stopObligations).toMatchObject([{ status: "paused", stops: 3 }]);
	expect(manager.getBranch().some(entry => entry.type === "custom" && entry.customType === "stop-obligations")).toBe(
		true,
	);
});

it.each(["throw", "timeout", "unavailable"] as const)("keeps %s stop judgments incomplete", async mode => {
	const manager = SessionManager.inMemory();
	let stops = 0;
	if (mode === "timeout") testSetCompletionHookTimeoutMs(10);
	const runner = await h.extensions(pi => {
		pi.register({
			on: "stop",
			hook: () => {
				stops++;
				if (mode === "throw") throw new Error("judge offline");
				if (mode === "timeout") return Promise.withResolvers<never>().promise;
				return { decision: "block", message: "judge offline", obligation: { id: "review", unavailable: true } };
			},
		});
	}, manager);
	const { session, mock } = h.create({ agentKind: "sub", extensionRunner: runner, sessionManager: manager });
	await session.prompt("Finish");
	await session.waitForIdle();
	expect(stops).toBe(1);
	expect(mock.calls).toHaveLength(1);
	expect(session.completionAccepted).toBe(false);
	expect(session.stopObligations[0]?.status).toBe("paused");
});

it("discards allow feedback after cancellation invalidates the generation", async () => {
	const manager = SessionManager.inMemory();
	const entered = Promise.withResolvers<void>();
	const result = Promise.withResolvers<SessionStopEventResult>();
	const runner = await h.extensions(pi => {
		pi.on("session_stop", () => {
			entered.resolve();
			return result.promise;
		});
	}, manager);
	const { session, mock } = h.create({ agentKind: "sub", extensionRunner: runner, sessionManager: manager });
	const running = session.prompt("Finish");
	await entered.promise;
	await session.abort();
	result.resolve({});
	await running;
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(1);
	expect(session.completionAccepted).toBe(false);
	expect(session.stopObligations).toEqual([]);
});

it("persists a registered gate before awaiting it and retains that hold after abort", async () => {
	const manager = SessionManager.inMemory();
	const entered = Promise.withResolvers<void>();
	const result = Promise.withResolvers<{ decision: "allow" }>();
	const runner = await h.extensions(pi => {
		pi.register({
			on: "stop",
			hook: async () => {
				entered.resolve();
				return result.promise;
			},
		});
	}, manager);
	const { session } = h.create({ agentKind: "sub", extensionRunner: runner, sessionManager: manager });
	const running = session.prompt("Finish");
	await entered.promise;
	expect(session.stopObligations).toMatchObject([{ id: "completion", progress: "pending" }]);
	await session.abort();
	result.resolve({ decision: "allow" });
	await running;
	await session.waitForIdle();
	expect(session.completionAccepted).toBe(false);
	expect(session.stopObligations).toMatchObject([{ id: "completion", progress: "pending" }]);
});
it("runs stop hooks after a terminal yield and corrects the result before acceptance", async () => {
	const manager = SessionManager.inMemory();
	let stops = 0;
	const runner = await h.extensions(pi => {
		pi.on("session_stop", () => (++stops === 1 ? { decision: "block", reason: "Fix submitted result." } : undefined));
	}, manager);
	const { session, mock } = h.create({
		agentKind: "sub",
		extensionRunner: runner,
		sessionManager: manager,
		tools: [
			{
				name: "yield",
				label: "yield",
				description: "Submit result",
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text", text: "submitted" }] }),
			},
		],
		mock: {
			responses: [
				{ content: [{ type: "toolCall", name: "yield", arguments: {} }] },
				{ content: ["Corrected report"] },
			],
		},
	});
	await session.prompt("Submit");
	await session.waitForIdle();
	expect(mock.calls).toHaveLength(2);
	expect(stops).toBe(2);
	expect(session.completionAccepted).toBe(true);
	expect(session.getLastAssistantMessage()?.content).toMatchObject([{ type: "text", text: "Corrected report" }]);
});
