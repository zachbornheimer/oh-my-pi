// A live session on the agent mesh, with scripted model replies, for `--inject` tests.
// argv: <root> [session file to resume]. Prints one JSON line per user message it takes.
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { bindAgentMesh } from "@oh-my-pi/pi-coding-agent/irc/mesh";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const [root, resume] = process.argv.slice(2);
if (!root) throw new Error("mesh-session: expected the temp root as the first argument");
process.chdir(root);
const authStorage = await AuthStorage.create(path.join(root, `auth-${process.pid}.db`));
authStorage.keys.setRuntime("anthropic", "test-key");
const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
const settings = Settings.isolated({ "compaction.enabled": false });
// Like a real omp, be connected before taking the session lease: an offline claim is invisible until enrolled.
await daemonClient();
const sessions = path.join(root, "sessions");
const sessionManager = resume ? await SessionManager.open(resume, sessions) : SessionManager.create(root, sessions);
const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: mock.stream,
	}),
	sessionManager,
	settings,
	modelRegistry,
});
const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
// Writing is what claims a new session, and what moves a copy of a held one to its own file.
await session.prompt("seed");
// MESH_SESSION_NO_KEY: the login expired since the session started.
if (process.env.MESH_SESSION_NO_KEY) modelRegistry.getApiKey = async () => undefined;
session.subscribe(event => {
	if (event.type !== "message_start" || event.message.role !== "user") return;
	const { content, attribution } = event.message;
	const text = typeof content === "string" ? content : content.map(part => ("text" in part ? part.text : "")).join("");
	say({ user: text, attribution });
});
// MESH_SESSION_OFFLINE: a running session other instances cannot message (older build, cross-instance off).
if (!process.env.MESH_SESSION_OFFLINE) bindAgentMesh(root, settings, session);
say({ sessionId: sessionManager.getSessionId(), file: sessionManager.getSessionFile() });
setInterval(() => {}, 1_000);
