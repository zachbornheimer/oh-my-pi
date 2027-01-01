import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

describe("archive memory tools in a session with an explicit tool list", () => {
	it("activates every memory tool the instructions name", async () => {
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
			streamFn: createMockModel({ responses: [] }).stream,
			toolNames: ["recall", "find"],
		});
		try {
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["recall", "retain", "find"]));
		} finally {
			await session.dispose();
		}
	});
});
