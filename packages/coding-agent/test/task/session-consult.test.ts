import { describe, expect, test } from "bun:test";
import { isReadOnlySessionConsult, runTaskOrSessionConsult } from "../../src/task/session-consult";
import type { AgentDefinition } from "../../src/task/types";
import type { RunAtaskTaskOptions } from "../../src/task/atask";

const agent: AgentDefinition = { name: "seance", source: "bundled", description: "Read history", systemPrompt: "Read only", tools: ["read", "find", "yield"] };
const options: RunAtaskTaskOptions = { sessionId: "consult-test", key: "consult-test", name: "consult", task: "What happened?", cwd: "/tmp", nativeId: "Consult" };
describe("read-only historical consultation is not an objective", () => {
	test("a bundled source-session consult without checks executes without atask", async () => {
		const consult = isReadOnlySessionConsult({ agent: "seance", sourceSession: "source-id" }, agent);
		expect(consult).toBe(true);
		let calls = 0;
		const result = await runTaskOrSessionConsult(consult, options, async (assignment, cwd) => { calls++; expect(assignment).toBe(options.task); expect(cwd).toBe(options.cwd); return "historical answer"; });
		expect(result).toBe("historical answer");
		expect(calls).toBe(1);
	});
	test("a plain task without checks remains refused", async () => {
		const consult = isReadOnlySessionConsult({ agent: "task" }, { ...agent, name: "task" });
		expect(consult).toBe(false);
		let launched = false;
		await expect(runTaskOrSessionConsult(consult, options, async () => { launched = true; return "bad"; })).rejects.toThrow();
		expect(launched).toBe(false);
	});
	test("a writable or custom seance fork without checks remains refused", async () => {
		for (const [params, definition] of [
			[{ agent: "seance", sourceSession: "source-id" }, { ...agent, tools: ["read", "write"] }],
			[{ agent: "seance", sourceSession: "source-id", isolated: true }, agent],
			[{ agent: "seance", sourceSession: "source-id", tools: ["custom"] }, agent],
			[{ agent: "seance", sourceSession: "source-id" }, { ...agent, source: "project" }],
		] as const) {
			const consult = isReadOnlySessionConsult(params, definition);
			expect(consult).toBe(false);
			await expect(runTaskOrSessionConsult(consult, options, async () => "bad")).rejects.toThrow();
		}
	});
});
