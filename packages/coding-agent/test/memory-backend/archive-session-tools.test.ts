import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

describe("archive memory tools in a session with an explicit tool list", () => {
	it.each([
		{ who: "a top-level session", taskDepth: 0, retains: true },
		{ who: "a subagent", taskDepth: 1, retains: false },
	])("keeps retain active for $who: $retains", async ({ taskDepth, retains }) => {
		using dir = TempDir.createSync("@omp-archive-tools-");
		const cwd = dir.path();
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "test-key");
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: cwd,
			model: getBundledModel("openai", "gpt-4o-mini"),
			modelRegistry: new ModelRegistry(auth),
			settings: Settings.isolated({ "memory.backend": "archive", "marketplace.autoUpdate": "off" }),
			sessionManager: SessionManager.inMemory(cwd),
			toolNames: ["recall", "find"],
			taskDepth,
		});
		try {
			expect(session.getActiveToolNames()).toContain("recall");
			expect(session.getActiveToolNames().includes("retain")).toBe(retains);
		} finally {
			await session.dispose();
		}
	});
});
