// Process entry hosting one scripted mesh session and printing the `--inject` parent protocol.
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
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

type FixtureFlags = {
	root: string;
	resumeFile: string | undefined;
	loginExpired: boolean;
	meshUnreachable: boolean;
};

type StartedSession = {
	session: AgentSession;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	settings: Settings;
};

function fixtureFlags(argv: readonly string[], env: NodeJS.ProcessEnv): FixtureFlags {
	const [root, resumeFile] = argv.slice(2);
	if (!root) throw new Error("mesh-session: expected the temp root as the first argument");
	return {
		root,
		resumeFile,
		loginExpired: Boolean(env.MESH_SESSION_NO_KEY),
		meshUnreachable: Boolean(env.MESH_SESSION_OFFLINE),
	};
}

function writeJsonLine(line: object): void {
	process.stdout.write(`${JSON.stringify(line)}\n`);
}

function userText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content.map(part => ("text" in part ? part.text : "")).join("");
}

function expireLogin(modelRegistry: ModelRegistry): void {
	modelRegistry.getApiKey = async () => undefined;
}

async function startScriptedSession(flags: FixtureFlags): Promise<StartedSession> {
	process.chdir(flags.root);
	const authStorage = await AuthStorage.create(path.join(flags.root, `auth-${process.pid}.db`));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({ "compaction.enabled": false });
	// Like a real omp, be connected before taking the session lease: an offline claim is invisible until enrolled.
	await daemonClient();
	const sessions = path.join(flags.root, "sessions");
	const sessionManager = flags.resumeFile
		? await SessionManager.open(flags.resumeFile, sessions, new FileSessionStorage())
		: SessionManager.create(flags.root, sessions, new FileSessionStorage());
	const modelRegistry = new ModelRegistry(authStorage, path.join(flags.root, "models.yml"));
	const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: [],
			},
			streamFn: mock.stream,
		}),
		sessionManager,
		settings,
		modelRegistry,
	});
	// Writing is what claims a new session, and what moves a copy of a held one to its own file.
	await session.prompt("seed");
	return { session, sessionManager, modelRegistry, settings };
}

function echoUserMessages(session: AgentSession): void {
	session.subscribe(event => {
		if (event.type !== "message_start" || event.message.role !== "user") return;
		const { content, attribution } = event.message;
		writeJsonLine({ user: userText(content), attribution });
	});
}

function stayAliveUntilKilled(): void {
	setInterval(() => {}, 1_000);
}

async function main(): Promise<void> {
	const flags = fixtureFlags(process.argv, process.env);
	const started = await startScriptedSession(flags);
	if (flags.loginExpired) expireLogin(started.modelRegistry);
	echoUserMessages(started.session);
	if (!flags.meshUnreachable) bindAgentMesh(flags.root, started.settings, started.session);
	writeJsonLine({ sessionId: started.sessionManager.getSessionId(), file: started.sessionManager.getSessionFile() });
	stayAliveUntilKilled();
}

await main();
