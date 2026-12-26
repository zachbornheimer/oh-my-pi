import { afterEach, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { toolSession } from "../helpers/tcodingagen12";

const CONTEXT_TOOLS = ["context_notes", "new_context"];

function createSession(enabled: boolean, { restricted = false, idSuffix = "" } = {}): ToolSession {
	const sessionManager = SessionManager.inMemory();
	return toolSession({
		cwd: process.cwd(),
		settings: Settings.isolated({ "compaction.experimentalContextManagement": enabled, "tools.commands": false }),
		sessionManager,
		getSessionId: () => `${sessionManager.getSessionId()}${idSuffix}`,
		getSessionSpawns: () => null,
		restrictToolNames: restricted,
	});
}

<<<<<<< HEAD
const toolNames = async (session: ToolSession, requested: string[]) =>
	(await createTools(session, requested)).map(tool => tool.name);

afterEach(() => {
	vi.restoreAllMocks();
});

test("enabling the experiment adds notes and rollover to an unrestricted set", async () => {
	expect(await toolNames(createSession(true), ["read", "grep"])).toEqual(expect.arrayContaining(CONTEXT_TOOLS));
});

test.each([
	["a disabled session, even by explicit name", () => createSession(false), ["read", ...CONTEXT_TOOLS]],
	["a restricted read-only session", () => createSession(true, { restricted: true }), ["read", "grep"]],
	["an advisor identity", () => createSession(true, { idSuffix: "-advisor" }), CONTEXT_TOOLS],
])("withholds context tools from %s", async (_label, create, requested) => {
	const names = await toolNames(create(), requested);
	for (const name of CONTEXT_TOOLS) expect(names).not.toContain(name);
});

test("SDK preserves the notes pair in an explicit runtime tool set and stores notes on the branch", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in registration test"));
	await using kit = new LeanSessionKit("@omp-context-tools-sdk-");
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const session = await kit.start({
		sessionManager,
		settings: Settings.isolated({ "compaction.experimentalContextManagement": true }),
		toolNames: ["read", "grep"],
=======
describe("experimental context tool registration", () => {
	test("disabled sessions cannot activate context tools even by explicit name", async () => {
		const tools = await createTools(createSession(false), ["read", "find", "context_notes", "new_context"]);
		expect(tools.map(tool => tool.name)).not.toContain("context_notes");
		expect(tools.map(tool => tool.name)).not.toContain("new_context");
	});

	test("enabling the experiment adds callable notes and rollover to an unrestricted recovery-capable set", async () => {
		const tools = await createTools(createSession(true), ["read", "find"]);
		const names = tools.map(tool => tool.name);
		expect(names).toContain("context_notes");
		expect(names).toContain("new_context");
	});

	test("restricted read-only sessions retain their explicit capability boundary", async () => {
		const tools = await createTools(createSession(true, true), ["read", "find"]);
		expect(tools.map(tool => tool.name)).not.toContain("context_notes");
		expect(tools.map(tool => tool.name)).not.toContain("new_context");
	});

	test("advisor identities cannot acquire a parent's journal tools", async () => {
		const session = createSession(true);
		session.getSessionId = () => `${session.sessionManager!.getSessionId!()}-advisor`;
		const tools = await createTools(session, ["context_notes", "new_context"]);
		expect(tools.map(tool => tool.name)).not.toContain("context_notes");
		expect(tools.map(tool => tool.name)).not.toContain("new_context");
	});
	test("SDK preserves the recovery-capable notes pair in an explicit runtime tool set", async () => {
		using tempDir = TempDir.createSync("@omp-context-tools-sdk-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("network disabled in registration test"));
		try {
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager,
				settings: Settings.isolated({ "compaction.experimentalContextManagement": true }),
				modelRegistry: new ModelRegistry(authStorage),
				model: getBundledModel("openai", "gpt-4o-mini"),
				toolNames: ["read", "find"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			try {
				expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["context_notes", "new_context"]));
				const notes = session.getToolByName("context_notes");
				if (!notes) throw new Error("expected registered context notes tool");
				await notes.execute("store-notebook", { text: "stored through SDK registration" });
				expect(sessionManager.getBranch()).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							type: "custom",
							customType: "experimental_context_notes",
							data: { version: 1, text: "stored through SDK registration" },
						}),
					]),
				);
			} finally {
				await session.dispose();
			}
		} finally {
			fetchSpy.mockRestore();
			authStorage.close();
		}
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});
	expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(CONTEXT_TOOLS));
	await session.getToolByName("context_notes")?.execute("store", { text: "stored through SDK" });
	expect(sessionManager.getBranch()).toContainEqual(
		expect.objectContaining({
			type: "custom",
			customType: "experimental_context_notes",
			data: { version: 1, text: "stored through SDK" },
		}),
	);
});
