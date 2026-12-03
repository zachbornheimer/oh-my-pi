import { describe, expect, it } from "bun:test";
import { repairDoubleEncodedJsonString, repairTaskParams } from "@oh-my-pi/pi-coding-agent/task/repair-args";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { isReadOnlyAgent } from "@oh-my-pi/pi-coding-agent/task";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";

function agentByName(agents: AgentDefinition[], name: string): AgentDefinition {
	const agent = agents.find(candidate => candidate.name === name);
	expect(agent).toBeDefined();
	return agent as AgentDefinition;
}

describe("task agent capability descriptions", () => {
	it("classifies bundled scout as the only read-only delegated agent", () => {
		const agents = loadBundledAgents();

		expect(isReadOnlyAgent(agentByName(agents, "scout"))).toBe(true);
		for (const name of ["task", "sonic", "reviewer"]) {
			expect(isReadOnlyAgent(agentByName(agents, name))).toBe(false);
		}
	});

	it("keeps `wait` read-only while any exec-tier tool disqualifies the agent", () => {
		const scout = agentByName(loadBundledAgents(), "scout");

		expect(isReadOnlyAgent({ ...scout, tools: ["read", "find", "wait", "yield"] })).toBe(true);
		expect(isReadOnlyAgent({ ...scout, tools: ["read", "find", "wait", "bash"] })).toBe(false);
	});
});

describe("repairDoubleEncodedJsonString", () => {
	it("decodes a uniformly double-encoded prose value", () => {
		// One JSON decode already applied by the provider; the value still
		// carries literal `\n`, `\"`, and `\u2014` because the model escaped twice.
		const doubled = '# Role\\nYou are a judge \\"describe this\\" return \\u2014';
		expect(repairDoubleEncodedJsonString(doubled)).toBe('# Role\nYou are a judge "describe this" return —');
	});

	it("decodes a double-encoded multi-line plain-text value", () => {
		expect(repairDoubleEncodedJsonString("line one\\nline two\\nline three")).toBe("line one\nline two\nline three");
	});

	it("preserves a Windows path (bare backslashes are not valid escapes)", () => {
		expect(repairDoubleEncodedJsonString("C:\\Users\\me")).toBe("C:\\Users\\me");
	});

	it("preserves text containing a bare double quote", () => {
		expect(repairDoubleEncodedJsonString('she said "hi" loudly')).toBe('she said "hi" loudly');
	});

	it("leaves a lone literal \\n mention alone (no double-encode signature)", () => {
		expect(repairDoubleEncodedJsonString("split lines on \\n then count")).toBe("split lines on \\n then count");
	});

	it("leaves a partially-decoded value (real newline mixed with literal escape) untouched", () => {
		// A real newline cannot appear inside a JSON string literal unescaped, so
		// the round-trip parse throws and the value is preserved as-is.
		const mixed = "real\nnewline with \\t tab";
		expect(repairDoubleEncodedJsonString(mixed)).toBe(mixed);
	});
});

describe("repairTaskParams", () => {
	it("repairs task and context, leaving agent/name intact", () => {
		const params: TaskParams = {
			agent: "task",
			// Carries the double-encode signature (two escapes) — a prose field
			// with this value WOULD be repaired; identifiers never are.
			name: "First\\nTask\\nCrew",
			context: 'judge \\"sketch\\" accuracy',
			task: "Score 0-100.\\nUse the full range.\\nNo bunching.",
		};

		const repaired = repairTaskParams(params);
		expect(repaired.agent).toBe("task");
		expect(repaired.name).toBe("First\\nTask\\nCrew");
		expect(repaired.context).toBe('judge "sketch" accuracy');
		expect(repaired.task).toBe("Score 0-100.\nUse the full range.\nNo bunching.");
	});

	it("repairs each batch item's task, leaving item name/agent intact", () => {
		const params: TaskParams = {
			context: "shared\\nbackground\\nnotes",
			tasks: [
				{ name: "Alpha\\nOne\\nTwo", agent: "task", task: "line one\\nline two\\nline three" },
				{ name: "Beta", task: "plain instructions" },
			],
		};

		const repaired = repairTaskParams(params);
		expect(repaired.context).toBe("shared\nbackground\nnotes");
		expect(repaired.tasks?.[0]?.task).toBe("line one\nline two\nline three");
		expect(repaired.tasks?.[0]?.name).toBe("Alpha\\nOne\\nTwo");
		expect(repaired.tasks?.[0]?.agent).toBe("task");
		// Untouched items keep their identity.
		expect(repaired.tasks?.[1]).toBe(params.tasks![1]!);
	});
});
