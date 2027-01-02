import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// The test cannot watch this process exit through the client, so the process records its own exit code.
process.on("exit", code => fs.writeFileSync(path.join(process.cwd(), "exit-code"), String(code)));

// An idle-teardown extension asks to shut down from a timer, after startup or during a running turn, with no
// client frame in flight. The real RPC mode must exit on that request alone, and must not cut off a running turn.
const shutdownOn = process.env.PI_TIMER_SHUTDOWN_ON === "agent_start" ? "agent_start" : "session_start";
const shutdownDelayMs = Number(process.env.PI_TIMER_SHUTDOWN_DELAY_MS ?? "300");
const mockDelayMs = Number(process.env.PI_MOCK_DELAY_MS ?? "0");
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const sessionManager = SessionManager.inMemory(process.cwd());
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		if (shutdownOn === "agent_start") {
			pi.on("agent_start", (_event, ctx) => {
				setTimeout(() => ctx.shutdown(), shutdownDelayMs);
			});
		} else {
			pi.on("session_start", (_event, ctx) => {
				setTimeout(() => ctx.shutdown(), shutdownDelayMs);
			});
		}
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"timer-shutdown",
);
const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
const mock = createMockModel({ handler: { content: ["ok"], delayMs: mockDelayMs } });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
	extensionRunner,
});
await runRpcMode(session);
