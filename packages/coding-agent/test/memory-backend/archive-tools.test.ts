import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { archiveBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/archive/backend";
import { MEMORY_BACKEND_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/memory-backend/tool-names";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const settings = Settings.isolated({ "memory.backend": "archive", "autolearn.enabled": true });

function makeSession(): ToolSession {
	const agentSession = { settings } as unknown as AgentSessionHandle;
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentSession: () => agentSession,
		settings,
	};
}

/** Every `backticked` identifier in a piece of model-facing text. */
const namedIn = (text: string): string[] => [...text.matchAll(/`([a-z_]+)`/g)].map(match => match[1]!);

/** Every tool the session can run: top-level ones and those mounted as tool commands. */
async function callableTools(requested?: string[]) {
	const session = makeSession();
	await createTools(session, requested);
	return session.toolRegistry!;
}

async function archiveTool(name: string) {
	const tool = (await callableTools()).get(name);
	if (!tool) throw new Error(`${name} was not built for the archive backend`);
	return tool;
}

async function textOf(name: string, params: object): Promise<string> {
	const result = await (await archiveTool(name)).execute("call", params as never);
	return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("archive memory tools", () => {
	it("provides every tool the archive instructions name, including for a narrowed tool list", async () => {
		// Root has no repository name, so the only backticked words left are tool names.
		const instructions = await archiveBackend.buildDeveloperInstructions("/tmp/agent", "/", settings);
		const named = namedIn(instructions!);
		expect(named.length).toBeGreaterThan(0);

		for (const requested of [undefined, ["read"]]) {
			const provided = await callableTools(requested);
			expect(named.filter(name => !provided.has(name))).toEqual([]);
		}
	});

	it("describes its memory tools without naming memory tools the backend lacks", async () => {
		const provided = await callableTools();
		const memoryNames: readonly string[] = MEMORY_BACKEND_TOOL_NAMES;
		const named = [...provided.values()]
			.filter(tool => memoryNames.includes(tool.name))
			.flatMap(tool => namedIn(tool.description ?? ""))
			.filter(name => memoryNames.includes(name));

		expect(named.filter(name => !provided.has(name))).toEqual([]);
		// The auto-learn
		expect([...provided.keys()]).toEqual(expect.arrayContaining(["recall", "retain", "autolearn_learn"]));
	});

	it("recalls archive hits with their source", async () => {
		const search = spyOn(archiveBackend, "search").mockResolvedValue({
			backend: "archive",
			query: "topic push",
			count: 1,
			items: [{ id: "a", content: "use fork push", source: "/s/one.jsonl", timestamp: "2026-12-01T00:00:00Z" }],
		});

		const text = await textOf("recall", { query: "topic push" });

		expect(text).toContain("use fork push");
		expect(text).toContain("/s/one.jsonl");
		expect(search.mock.calls[0]![1]).toBe("topic push");
	});

	it("fails recall instead of reporting no memories when the search could not run", async () => {
		spyOn(archiveBackend, "search").mockResolvedValue({
			backend: "archive",
			query: "topic push",
			count: 0,
			items: [],
			degraded: "embedding_unavailable",
			message: "semantic search did not run (no embedder)",
		});

		await expect(textOf("recall", { query: "topic push" })).rejects.toThrow("semantic search did not run");
	});

	it("retains into the directory's scope unless the item is global", async () => {
		const save = spyOn(archiveBackend, "save").mockResolvedValue({ backend: "archive", stored: 1, ids: ["a"] });

		const text = await textOf("retain", {
			items: [
				{ content: "local fact", scope: "project" },
				{ content: "shared fact", scope: "global" },
			],
		});

		expect(text).toBe("2 memories stored.");
		expect(save.mock.calls.map(call => [call[1].content, call[1].scope])).toEqual([
			["local fact", undefined],
			["shared fact", "global"],
		]);
	});

	it("says what was kept when the archive stores only part of a batch", async () => {
		spyOn(archiveBackend, "save")
			.mockResolvedValueOnce({ backend: "archive", stored: 1, ids: ["a"] })
			.mockResolvedValueOnce({ backend: "archive", stored: 0 });

		await expect(textOf("retain", { items: [{ content: "kept" }, { content: "dropped" }] })).rejects.toThrow(
			"item 1 (id a)",
		);
	});

	it("stores an auto-learn lesson in the archive", async () => {
		const save = spyOn(archiveBackend, "save").mockResolvedValue({ backend: "archive", stored: 1, ids: ["a"] });

		await textOf("autolearn_learn", { memory: "a lesson" });

		expect(save.mock.calls[0]![1].content).toBe("a lesson");
	});
});
