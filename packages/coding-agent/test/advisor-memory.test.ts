import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
let tempDir: TempDir;
let session: AgentSession | undefined;

afterAll(() => authStorage.close());
afterEach(async () => {
	await session?.dispose();
	session = undefined;
	await tempDir.remove().catch(() => {});
});

async function startAdvised(backend: string, inMemory = false) {
	const settings = Settings.isolated({
		"async.enabled": false,
		"advisor.enabled": true,
		"compaction.enabled": false,
		"memory.backend": backend,
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": false,
		"mnemopi.autoRetain": false,
	});
	settings.setModelRole("advisor", `${model.provider}/${model.id}`);
	await settings.reloadForCwd(tempDir.path());
	const cwd = tempDir.path();
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager: inMemory ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, cwd),
		agentRegistry: new AgentRegistry(),
		authStorage,
		modelRegistry,
		settings,
		model,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	}));
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Expected advisor agent to exist");
	const tools = new Map<string, AgentTool>(advisor.state.tools.map(tool => [tool.name, tool]));
	return { session, advisor, tools };
}

describe("advisor memory context", () => {
	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await Bun.write(memoryFile, `- ${decision}\n`);

		const { session, advisor, tools } = await startAdvised("sharpshooter");
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		expect(tools.has("recall")).toBe(false);
	});

	it("grants the default advisor roster a recall tool when the backend builds one", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall tool.
		const { tools } = await startAdvised("hindsight");
		expect(["recall", "read", "retain", "edit"].map(name => tools.has(name))).toEqual([true, true, false, false]);
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("@pi-advisor-memory-urls-");
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		try {
			const memoryRoot = getMemoryRoot(tempDir.path(), tempDir.path());
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(`${memoryRoot}/memory_summary.md`, "Advisor project summary marker.\n");

			const { session, tools } = await startAdvised(backend, true);
			expect(session.sessionFile).toBeUndefined();
<<<<<<< HEAD
			const call = (name: string, args: Record<string, string>) => tools.get(name)!.execute(name, args);
			const unavailableRoot = `active backend: ${backend}`;
			for (const [name, args] of [
				["read", { path: "memory://root" }],
				["find", { path: "memory://root", pattern: "Advisor project summary marker" }],
				["find", { path: "memory://root" }],
				["find", { path: "memory://root/*.md" }],
			] as const) {
				await expect(call(name, args)).rejects.toThrow(unavailableRoot);
			}

			if (backend === "hindsight") {
				await expect(call("read", { path: "memory://some-id" })).rejects.toThrow(
=======
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected advisor agent to exist");
			const read = advisor.state.tools.find(tool => tool.name === "read");
			const find = advisor.state.tools.find(tool => tool.name === "find");
			if (!read || !find) throw new Error("Expected default advisor URL tools");

			const unavailableRoot = `active backend: ${backend}`;
			await expect(read.execute("advisor-root-read", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(
				find.execute("advisor-root-grep", {
					path: "memory://root",
					pattern: "Advisor project summary marker",
				}),
			).rejects.toThrow(unavailableRoot);
			await expect(find.execute("advisor-root-glob", { path: "memory://root" })).rejects.toThrow(unavailableRoot);
			await expect(find.execute("advisor-root-glob", { path: "memory://root/*.md" })).rejects.toThrow(
				unavailableRoot,
			);

			if (backend === "mnemopi") {
				for (let attempt = 0; !session.getMnemopiSessionState() && attempt < 100; attempt++) {
					await Bun.sleep(10);
				}
				const id = session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
				if (!id) throw new Error("Expected a stored memory id");
				const row = await read.execute("advisor-memory-read", { path: `memory://${id}` });
				expect(JSON.stringify(row.content)).toContain("Advisor scoped memory marker.");
				const match = await find.execute("advisor-memory-grep", {
					path: `memory://${id}`,
					pattern: "Advisor scoped memory marker",
				});
				expect(JSON.stringify(match.content)).toContain("Advisor scoped memory marker.");
			} else {
				await expect(read.execute("advisor-memory-read", { path: "memory://some-id" })).rejects.toThrow(
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
					"Hindsight memories are not addressable via memory://",
				);
				return;
			}
			for (let attempt = 0; !session.getMnemopiSessionState() && attempt < 100; attempt++) await Bun.sleep(10);
			const id = session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
			const marker = "Advisor scoped memory marker";
			for (const result of [
				await call("read", { path: `memory://${id}` }),
				await call("find", { path: `memory://${id}`, pattern: marker }),
			]) {
				expect(JSON.stringify(result.content)).toContain(`${marker}.`);
			}
		} finally {
			setAgentDir(previousAgentDir);
		}
	});
});
