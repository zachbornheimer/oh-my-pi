import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pythonKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { toolCommandNames } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { createTools, resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

Bun.env.PI_PYTHON_SKIP_CHECK = "1";

function createTestSession(overrides: Partial<ToolSession> = {}, settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"dev.autoqa": false,
			"lsp.formatOnWrite": true,
			"bashInterceptor.enabled": true,
			...settings,
		}),
		...overrides,
	};
}

/** Names of the tools created for a fresh session. */
async function toolNames(
	overrides: Partial<ToolSession> = {},
	settings: Record<string, unknown> = {},
	requested?: string[],
): Promise<string[]> {
	return (await createTools(createTestSession(overrides, settings), requested)).map(tool => tool.name);
}

const activeGoal = () => ({
	enabled: true,
	mode: "active" as const,
	goal: {
		id: "goal-1",
		objective: "Ship the release",
		status: "active" as const,
		tokenBudget: 25,
		tokensUsed: 5,
		timeUsedSeconds: 0,
		createdAt: 1,
		updatedAt: 1,
	},
});

describe("createTools", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("creates all builtin tools by default", async () => {
<<<<<<< HEAD
		// Tool-command mounting (default-on) would move discoverables like lsp and web_search into bash commands.
		const names = await toolNames({}, { "tools.commands": false });
		for (const name of [
			"eval",
			"bash",
			"read",
			"edit",
			"write",
			"find",
			"lsp",
			"task",
			"todo",
			"web_search",
		]) {
			expect(names).toContain(name);
		}
=======
		// xdev mounting (default-on) would unmount discoverables like lsp and
		// web_search into xd://; disable it to assert the full builtin set.
		const session = createTestSession({ settings: createSettingsWithOverrides({ "tools.xdev": false }) });
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		// Core tools should always be present
		expect(names).toContain("eval");
		expect(names).toContain("bash");
		expect(names).toContain("read");
		expect(names).toContain("edit");
		expect(names).toContain("write");
		expect(names).toContain("find");
		expect(names).toContain("lsp");
		expect(names).toContain("task");
		expect(names).toContain("todo");
		expect(names).toContain("web_search");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(names).not.toContain("fetch");
		expect(names).not.toContain("vim");
	});

<<<<<<< HEAD
	it.each<[string, Partial<ToolSession>, Record<string, unknown>, string[], string[]]>([
		["normalizes legacy names", {}, { "astGrep.enabled": false }, ["search", "glob", "grep"], ["find"]],
		["lowercases a requested subset", {}, {}, ["Read", "Write"], ["read", "write"]],
		["includes hidden tools when requested", {}, {}, ["yield"], ["yield"]],
		[
			"excludes lsp when the session disables LSP",
			{ enableLsp: false },
			{},
			["read", "lsp", "write"],
			["read", "write"],
		],
		["drops ask when ask.enabled is false", { hasUI: true }, { "ask.enabled": false }, ["ask", "read"], ["read"]],
		["drops a requested disabled builtin", {}, { "bash.enabled": false }, ["bash", "read"], ["read"]],
		[
			"auto-includes goal in active goal mode",
			{ getGoalModeState: activeGoal },
			{ "goal.enabled": true },
			["read"],
			["read", "goal"],
		],
		[
			"does not widen a restricted list for an active goal",
			{ restrictToolNames: true, getGoalModeState: activeGoal },
			{ "goal.enabled": true },
			["read", "write"],
			["read", "write"],
		],
	])("%s", async (_name, overrides, settings, requested, expected) => {
		expect(await toolNames(overrides, settings, requested)).toEqual(expected);
=======
	it("normalizes legacy explicit tool names", async () => {
		const session = createTestSession({
			settings: createSettingsWithOverrides({ "astGrep.enabled": false }),
		});
		const tools = await createTools(session, ["search", "glob", "grep"]);
		const names = tools.map(t => t.name);

		expect(names.filter(name => name === "find")).toHaveLength(1);
		expect(names).not.toContain("grep");
		expect(names).not.toContain("glob");
		expect(names).not.toContain("search");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("publishes exact modes independently of semantic judge detection", async () => {
		const session = createTestSession({ restrictToolNames: true }, { "find.enabled": "auto" });
		const resolveAutoFind = vi.fn(async () => false);
		const tools = await createTools(session, ["glob", "grep", "Find"], { resolveAutoFind });
		expect(tools.map(tool => tool.name)).toEqual(["find"]);
		expect(resolveAutoFind).not.toHaveBeenCalled();
		const livePlan = await resolveBuiltinToolPlan(session, ["Find"]);
		expect(livePlan.names).toEqual(["find"]);
		expect(livePlan.isAllowed("find")).toBe(true);
	});

	it.each([
		{ mode: "on", toolNames: ["glob", "find"], expectedNames: ["find"] },
		{ mode: "off", toolNames: ["glob", "find"], expectedNames: [] },
		{ mode: "auto", toolNames: ["glob"], expectedNames: ["find"] },
		{ mode: "auto", toolNames: undefined, expectedNames: [] },
	])(
		"does not probe auto-find for $mode with a restricted request of $toolNames",
		async ({ mode, toolNames, expectedNames }) => {
			const session = createTestSession({ restrictToolNames: true }, { "find.enabled": mode });
			const resolveAutoFind = vi.fn(async () => false);
			const tools = await createTools(session, toolNames && [...toolNames], { resolveAutoFind });
			expect(tools.map(tool => tool.name)).toEqual([...expectedNames]);
			expect(resolveAutoFind).not.toHaveBeenCalled();
		},
	);

	it("still exposes eval when only the js backend is allowed or the python kernel is unavailable", async () => {
		expect(await toolNames({}, { "eval.py": false, "eval.js": true })).toContain("eval");
		vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({
			ok: false,
			reason: "missing python",
		});
		expect(await toolNames({}, {}, ["eval"])).toEqual(["eval"]);
	});

	it("keeps an explicit tool list top-level when it omits bash", async () => {
		const session = createTestSession();
		const tools = await createTools(session, ["read", "lsp", "write"]);
		expect(session.toolCommands).toBeUndefined();
		expect(tools.map(tool => tool.name)).toEqual(["read", "lsp", "write"]);
	});

	it("updates an already-created yield tool to the active workpool key schema", async () => {
		let items: Array<{ id: string; index: number }> = [];
		const tools = await createTools(
			createTestSession({ requireYieldTool: true, getWorkPoolYieldItems: () => items }),
		);
		const yieldTool = tools.find(tool => tool.name === "yield")!;
		expect(Reflect.get(yieldTool.parameters, "properties")).toHaveProperty("type");
		expect(Reflect.get(yieldTool.parameters, "properties")).not.toHaveProperty("key");

		items = [{ id: "pool#1", index: 1 }];
		expect(Reflect.get(yieldTool.parameters, "required")).toEqual(["key"]);
		const properties = Reflect.get(yieldTool.parameters, "properties");
		expect(properties).toHaveProperty("key");
		expect(properties).not.toHaveProperty("type");
	});

	it("gives yield sessions yield but not todo, unless prewalk is armed", async () => {
		// The prewalk plan nudge + todo gate need the child to commit its own todo list before the model hand-off.
		const subagent = await toolNames({ requireYieldTool: true });
		expect(subagent).toContain("yield");
		expect(subagent).not.toContain("todo");
		expect(await toolNames({ requireYieldTool: true, prewalkArmed: true })).toContain("todo");
	});

	it("offers ask only with a UI and ask.enabled", async () => {
		expect(await toolNames({ hasUI: false })).not.toContain("ask");
		expect(await toolNames({ hasUI: true })).toContain("ask");
		expect(await toolNames({ hasUI: true }, { "ask.enabled": false })).not.toContain("ask");
	});

	it("filters disabled builtin tools by settings", async () => {
<<<<<<< HEAD
		const disabled = ["glob", "grep", "astGrep", "astEdit", "bash", "launch", "web_search", "browser"];
		const names = await toolNames({}, Object.fromEntries(disabled.map(name => [`${name}.enabled`, false])));
		for (const name of ["bash", "launch", "glob", "grep", "ast_grep", "ast_edit", "web_search", "browser"]) {
			expect(names).not.toContain(name);
		}
=======
		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"find.enabled": "off",
				"astGrep.enabled": false,
				"astEdit.enabled": false,
				"bash.enabled": false,
				"launch.enabled": false,
				"web_search.enabled": false,
				"browser.enabled": false,
			}),
		});
		const tools = await createTools(session);
		const names = tools.map(t => t.name);

		expect(names).not.toContain("bash");
		expect(names).not.toContain("launch");
		expect(names).not.toContain("find");
		expect(names).not.toContain("ast_grep");
		expect(names).not.toContain("ast_edit");
		expect(names).not.toContain("web_search");
		expect(names).not.toContain("browser");

		const requestedTools = await createTools(createTestSession({ settings: session.settings }), ["bash", "read"]);
		// `write` joins as the device-only xd:// transport: read was granted,
		// write omitted (see the "device-only xd:// transport write" test).
		expect(requestedTools.map(t => t.name)).toEqual(["read", "write"]);
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("presents report_issue top-level without bash and as a command with it when Auto-QA is on", async () => {
		const topLevel = createTestSession({}, { "dev.autoqa": true });
		expect((await createTools(topLevel, ["read"])).map(tool => tool.name)).toEqual(["read", "report_issue"]);
		expect(topLevel.toolCommands).toBeUndefined();

		const withBash = createTestSession({}, { "dev.autoqa": true });
		expect((await createTools(withBash, ["bash", "read"])).map(tool => tool.name)).not.toContain("report_issue");
		expect(toolCommandNames(withBash)).toContain("report_issue");
	});

	it("records active tools on the original session object", async () => {
		const session = createTestSession();
		await createTools(session, ["bash"]);
		expect(session.isToolActive?.("bash")).toBe(true);
		expect(session.isToolActive?.("read")).toBe(false);
	});

	it("grants wait to subagents when explicitly requested", async () => {
		const settings = { "async.enabled": true };
		expect(await toolNames({}, settings, ["read", "wait"])).toContain("wait");
		expect(await toolNames({ taskDepth: 1 }, settings, ["read", "wait"])).toContain("wait");
	});

	it.each<[string, Partial<ToolSession>, boolean, string[] | undefined, boolean]>([
		["top level, requested", {}, true, ["checkpoint", "rewind"], true],
		["subagent, requested", { taskDepth: 1 }, true, ["checkpoint", "rewind"], true],
		["subagent, not requested", { taskDepth: 1 }, true, undefined, false],
		["subagent, disabled", { taskDepth: 1 }, false, ["checkpoint", "rewind"], false],
		["subagent, only checkpoint requested", { taskDepth: 1 }, true, ["checkpoint"], true],
		["subagent, only rewind requested", { taskDepth: 1 }, true, ["rewind"], true],
		["subagent, neither requested", { taskDepth: 1 }, true, ["read"], false],
		[
			"restricted subagent, one side requested",
			{ taskDepth: 1, restrictToolNames: true },
			true,
			["checkpoint"],
			true,
		],
	])("pairs checkpoint/rewind: %s", async (_name, overrides, enabled, requested, present) => {
		const names = await toolNames(overrides, { "checkpoint.enabled": enabled }, requested);
		expect([names.includes("checkpoint"), names.includes("rewind")]).toEqual([present, present]);
	});
});
