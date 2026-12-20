import { afterEach, expect, it } from "bun:test";
import type { AgentSession } from "../../src/session/agent-session";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { finalizeSubagentLifecycle } from "../../src/task/executor";

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentRegistry.resetGlobalForTests();
});
it("a normal ready task remains registered and resumable after ending", async () => {
	const id = "ReadyNormal";
	let disposed = false;
	const session = {
		prepareForHeadlessAdvisorDrain() {},
		async waitForAdvisorCatchup() {
			return true;
		},
		async dispose() {
			disposed = true;
		},
	} as unknown as AgentSession;
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		status: "running",
		session,
		sessionFile: "/tmp/ready-normal.jsonl",
	});
	const reviveSession = async () => session;
	await finalizeSubagentLifecycle({
		id,
		session,
		aborted: false,
		keepAlive: true,
		isolated: false,
		agentIdleTtlMs: 0,
		maxIdleAgents: 0,
		reviveSession,
	});
	expect(AgentRegistry.global().get(id)?.session).toBe(session);
	expect(AgentRegistry.global().get(id)?.status).toBe("idle");
	expect(disposed).toBe(false);
	await AgentLifecycleManager.global().release(id);
	expect(disposed).toBe(true);
});
