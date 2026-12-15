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
const options: RunAtaskTaskOptions = {
	sessionId: "consult-test",
	key: "consult-test",
	name: "consult",
	task: "What happened?",
	cwd: "/tmp",
	nativeId: "Consult",
};
describe("read-only historical consultation is not an objective", () => {
	test("a bundled source-session consult without checks executes without atask", async () => {
		const consult = isReadOnlySessionConsult({ agent: "seance", sourceSession: "source-id" }, agent);
		expect(consult).toBe(true);
		let calls = 0;
		const result = await runTaskOrSessionConsult(consult, options, async (assignment, cwd) => {
			calls++;
			expect(assignment).toBe(options.task);
			expect(cwd).toBe(options.cwd);
			return "historical answer";
		});
		expect(result).toBe("historical answer");
		expect(calls).toBe(1);
	});
	test("accepts the command literal and rejects each unsafe field change", () => {
		const command = {
			agent: "seance",
			sourceSession: "/repo/.omp/sessions/contract.jsonl",
			task: "question",
			solutionSpace: "historical consult",
			model: "openai/requested-model",
		};
		expect(isReadOnlySessionConsult(command, { ...agent, tools: ["read", "find"] })).toBe(true);
		for (const params of [
			{ ...command, agent: "task" },
			{ ...command, sourceSession: "" },
			{ ...command, isolated: true },
			{ ...command, tools: ["read"] },
		])
			expect(isReadOnlySessionConsult(params, agent)).toBe(false);
		for (const changed of [
			{ ...agent, name: "task" },
			{ ...agent, source: "project" as const },
			{ ...agent, tools: ["read", "write"] },
			{ ...agent, tools: [] },
			{ ...agent, spawns: "*" as const },
		])
			expect(isReadOnlySessionConsult(command, changed)).toBe(false);
	});
	test("a plain task without checks remains refused", async () => {
		const consult = isReadOnlySessionConsult({ agent: "task" }, { ...agent, name: "task" });
		expect(consult).toBe(false);
		let launched = false;
		await expect(
			runTaskOrSessionConsult(consult, options, async () => {
				launched = true;
				return "bad";
			}),
		).rejects.toThrow();
		expect(launched).toBe(false);
	});
	test("a writable or custom seance fork without checks remains refused", async () => {
		for (const [params, definition] of [
			[
				{ agent: "seance", sourceSession: "source-id" },
				{ ...agent, tools: ["read", "write"] },
			],
			[{ agent: "seance", sourceSession: "source-id", isolated: true }, agent],
			[{ agent: "seance", sourceSession: "source-id", tools: ["custom"] }, agent],
			[
				{ agent: "seance", sourceSession: "source-id" },
				{ ...agent, source: "project" },
			],
		] as const) {
			const consult = isReadOnlySessionConsult(params, definition);
			expect(consult).toBe(false);
			await expect(runTaskOrSessionConsult(consult, options, async () => "bad")).rejects.toThrow();
		}
	});
});
