import { describe, expect, it, vi } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { useSessionHarness } from "../helpers/agent-session-8";

describe("AgentSession fatal recovery hint", () => {
	const harness = useSessionHarness();

	/** The `[Recovery]` command a fatal exit would print for a saved session of this kind. */
	async function recoveryCommand(agentKind: "main" | "sub") {
		const providers: Array<() => postmortem.FatalRecoveryHint | undefined> = [];
		vi.spyOn(postmortem, "registerFatalRecoveryHint").mockImplementation(provider => {
			providers.push(provider);
			return () => {};
		});
		const sessionManager = SessionManager.create(harness.cwd, harness.cwd);
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		harness.create({ sessionManager, config: { agentKind } });
		return {
			id: sessionManager.getSessionId(),
			commands: providers.map(provider => provider()?.command).filter(Boolean),
		};
	}

	it("offers to resume a saved main session", async () => {
		const { id, commands } = await recoveryCommand("main");
		expect(commands).toHaveLength(1);
		expect(commands[0]).toContain(id);
	});

	it("offers nothing for a subagent, whose id --resume cannot open", async () => {
		const { commands } = await recoveryCommand("sub");
		expect(commands).toEqual([]);
	});
});
