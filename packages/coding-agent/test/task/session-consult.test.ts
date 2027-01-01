import { describe, expect, test } from "bun:test";
import { isReadOnlySessionConsult, runTaskOrSessionConsult } from "../../src/task/session-consult";
import type { AgentDefinition } from "../../src/task/types";
import type { RunAtaskTaskOptions } from "../../src/task/atask";

const agent: AgentDefinition = {
	name: "seance",
	source: "bundled",
	description: "Read history",
	systemPrompt: "Read only",
	tools: ["read", "find", "yield"],
};
const scout: AgentDefinition = {
	name: "scout",
	source: "bundled",
	description: "Read files",
	systemPrompt: "Read only",
	tools: ["read", "find", "ast_grep", "web_search"],
};
const researcher: AgentDefinition = {
	name: "researcher",
	source: "project",
	description: "Read project",
	systemPrompt: "Read only",
	tools: ["read", "find"],
};
const options: RunAtaskTaskOptions = {
	sessionId: "consult-test",
	key: "consult-test",
	name: "consult",
	task: "What happened?",
	cwd: "/tmp",
	nativeId: "Consult",
};
describe("read-only agents are not objectives", () => {
	test.each([
		{ label: "seance consult", params: { agent: "seance", sourceSession: "source-id" }, definition: agent },
		{ label: "scout", params: { agent: "scout" }, definition: scout },
		{ label: "project read-only researcher", params: { agent: "researcher" }, definition: researcher },
		{
			label: "isolated read-only agent",
			params: { agent: "seance", sourceSession: "source-id", isolated: true },
			definition: agent,
		},
	])("a $label without checks executes without atask", async ({ params, definition }) => {
		const readOnly = isReadOnlySessionConsult(params, definition);
		expect(readOnly).toBe(true);
		let calls = 0;
		const result = await runTaskOrSessionConsult(readOnly, options, async (assignment, cwd, taskId) => {
			calls++;
			expect(assignment).toBe(options.task);
			expect(cwd).toBe(options.cwd);
			expect(taskId).toBe("");
			return "read-only answer";
		});
		expect(result).toBe("read-only answer");
		expect(calls).toBe(1);
	});
	test("accepts read-only field changes and rejects writable, unknown, or custom-tool spawns", () => {
		const command = {
			agent: "seance",
			sourceSession: "/repo/.omp/sessions/contract.jsonl",
			task: "question",
			solutionSpace: "historical consult",
			model: "openai/requested-model",
		};
		expect(isReadOnlySessionConsult(command, { ...agent, tools: ["read", "find"] })).toBe(true);
		for (const params of [
			{ ...command, sourceSession: "" },
			{ ...command, isolated: true },
		])
			expect(isReadOnlySessionConsult(params, agent)).toBe(true);
		for (const params of [
			{ ...command, agent: "task" },
			{ ...command, tools: ["read"] },
		])
			expect(isReadOnlySessionConsult(params, agent)).toBe(false);
		for (const [params, definition] of [
			[{ ...command, agent: "task" }, agent],
			[command, { ...agent, tools: ["read", "write"] }],
			[command, { ...agent, tools: [] }],
			[{ agent: "seance" }, undefined],
		] as [Parameters<typeof isReadOnlySessionConsult>[0], AgentDefinition | undefined][])
			expect(isReadOnlySessionConsult(params, definition)).toBe(false);
		// A read-only definition stays exempt regardless of source or spawn capability; any spawned editable
		// child still passes its own preflight.
		expect(isReadOnlySessionConsult(command, { ...agent, source: "project" })).toBe(true);
		expect(isReadOnlySessionConsult(command, { ...agent, spawns: "*" })).toBe(true);
		expect(isReadOnlySessionConsult({ ...command, agent: "task" }, { ...agent, name: "task" })).toBe(true);
	});
	test("a plain writable task without checks remains refused", async () => {
		const taskDefinition: AgentDefinition = { ...agent, name: "task", tools: undefined };
		const readOnly = isReadOnlySessionConsult({ agent: "task" }, taskDefinition);
		expect(readOnly).toBe(false);
		let launched = false;
		await expect(
			runTaskOrSessionConsult(readOnly, options, async () => {
				launched = true;
				return "bad";
			}),
		).rejects.toThrow();
		expect(launched).toBe(false);
	});
	test("a writable or custom-tool read-only agent without checks remains refused", async () => {
		for (const [params, definition] of [
			[
				{ agent: "seance", sourceSession: "source-id" },
				{ ...agent, tools: ["read", "write"] },
			],
			[{ agent: "seance", sourceSession: "source-id", tools: ["custom"] }, agent],
			[
				{ agent: "seance", sourceSession: "source-id" },
				{ ...agent, source: "project", tools: ["read", "bash"] },
			],
		] as [Parameters<typeof isReadOnlySessionConsult>[0], AgentDefinition | undefined][]) {
			const readOnly = isReadOnlySessionConsult(params, definition);
			expect(readOnly).toBe(false);
			await expect(runTaskOrSessionConsult(readOnly, options, async () => "bad")).rejects.toThrow();
		}
	});
});
