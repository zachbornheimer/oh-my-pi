/**
 * Contract: `/schema <schema> <prompt>` in the TUI ends one turn of a live session with a schema-valid
 * value or a reported failure. The model receives the schema as the `yield` tool's `data` parameter, never
 * as text in the user's prompt, and the tool is gone when the turn ends. Text hosts refuse the command.
 * `--schema` is `--output-schema`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { splitSchemaArgs } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/schema";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { bareSessionOptions, initializeRunnerForTest } from "./helpers/sdk-bare-session";

const ANSWER = JSON.stringify({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });
const COUNT = JSON.stringify({ type: "object", properties: { count: { type: "number" } }, required: ["count"] });

const yieldCall = (data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { data } }],
});
const prose = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });
const block = (data: unknown): string => `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;

let tempDir: TempDir;
let authStorage: AuthStorage;
let session: AgentSession | undefined;

beforeAll(async () => {
	tempDir = await TempDir.create("schema-command-");
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	registerMockApi();
});
afterAll(async () => {
	authStorage.close();
	await tempDir.remove();
});
afterEach(async () => {
	await session?.dispose();
	session = undefined;
});

interface Shown {
	result?: unknown;
	excluded?: boolean;
	error?: string;
}

async function start(mock: MockModel, extensions: ExtensionFactory[] = []) {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const settings = Settings.isolated({ "retry.enabled": false, "compaction.enabled": false });
	({ session } = await createAgentSession({
		...bareSessionOptions(),
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		sessionManager,
		settings,
		model: mock.model,
		toolNames: [],
		// A restricted tool set also drops inline extensions.
		restrictToolNames: extensions.length === 0,
		extensions,
	}));
	const live = session;
	initializeRunnerForTest(live.extensionRunner);
	/** Types `text` into the TUI and waits for what it shows: the result block, or an error. */
	const run = async (text: string): Promise<Shown> => {
		const done = Promise.withResolvers<Shown>();
		const unsubscribe = live.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "custom") return;
			if (event.message.customType !== "schema-result") return;
			done.resolve({ result: event.message.content, excluded: event.message.excludeFromContext });
		});
		const ctx = createInteractiveModeContext({
			session: live,
			sessionManager,
			settings,
			composer: { setText: () => {}, addToHistory: () => {} },
			showStatus: () => {},
			showError: message => done.resolve({ error: message }),
		});
		try {
			await executeBuiltinSlashCommand(text, { ctx });
			return await done.promise;
		} finally {
			unsubscribe();
		}
	};
	return { session: live, sessionManager, settings, run };
}

/** The `data` parameter the model was offered on one request, or undefined when `yield` was not offered. */
function offeredData(mock: MockModel, call: number): string | undefined {
	const tool = mock.calls[call]?.context.tools?.find(candidate => candidate.name === "yield");
	return tool ? JSON.stringify(tool.parameters) : undefined;
}

function userTexts(mock: MockModel, call: number): string[] {
	return (mock.calls[call]?.context.messages ?? []).flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return [message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")];
	});
}

describe("/schema", () => {
	it("shows the yielded value, offers the schema as yield's data and leaves the prompt alone", async () => {
		const mock = createMockModel({ responses: [yieldCall({ answer: "42" })] });
		const { session, run } = await start(mock);

		// Excluded: the model already has its own yield call.
		expect(await run(`/schema ${ANSWER} what is the answer?`)).toEqual({
			result: block({ answer: "42" }),
			excluded: true,
		});

		expect(offeredData(mock, 0)).toContain('"answer"');
		const [sent, ...others] = userTexts(mock, 0);
		expect(others).toEqual([]);
		// The session may prefix its own reminders; the typed prompt carries no schema.
		expect(sent).toEndWith("what is the answer?");
		expect(sent).not.toContain("properties");
		expect(session.getActiveToolNames()).not.toContain("yield");
		expect(mock.calls).toHaveLength(1);
	});

	it("offers the second turn its own schema, not the first turn's", async () => {
		const mock = createMockModel({ responses: [yieldCall({ answer: "a" }), yieldCall({ count: 2 })] });
		const { run } = await start(mock);

		await run(`/schema ${ANSWER} first`);
		const second = await run(`/schema ${COUNT} second`);

		expect(offeredData(mock, 1)).toContain('"count"');
		expect(offeredData(mock, 1)).not.toContain('"answer"');
		expect(second.result).toBe(block({ count: 2 }));
	});

	it("asks again when the model answers in prose", async () => {
		const mock = createMockModel({ responses: [prose("It is 42."), yieldCall({ answer: "42" })] });
		const { run } = await start(mock);

		const shown = await run(`/schema ${ANSWER} what is the answer?`);

		expect(mock.calls).toHaveLength(2);
		expect(shown.result).toBe(block({ answer: "42" }));
	});

	it("fails, and removes the tool, when the model never yields", async () => {
		const mock = createMockModel({ handler: prose("It is 42.") });
		const { session, run } = await start(mock);

		expect(await run(`/schema ${ANSWER} what is the answer?`)).toEqual({
			error: "/schema failed: the run ended without a result",
		});

		expect(session.getActiveToolNames()).not.toContain("yield");
	});

	it("fails a result that still violates the schema after the yield retries", async () => {
		// A missing required field, which tool-argument coercion cannot repair.
		const mock = createMockModel({ handler: yieldCall({ reply: "42" }) });
		const { run } = await start(mock);

		const shown = await run(`/schema ${ANSWER} what is the answer?`);

		expect(shown.error).toStartWith("/schema failed: schema_violation");
	});

	// `/new` and `/resume` abort without an interrupt reason: no reminder may follow them.
	it("sends nothing more once the session is aborted", async () => {
		const mock = createMockModel({
			handler: () => {
				void session?.abort();
				return prose("It is 42.");
			},
		});
		const { run } = await start(mock);

		const shown = await run(`/schema ${ANSWER} what is the answer?`);

		expect(shown.error).toStartWith("/schema failed:");
		expect(mock.calls).toHaveLength(1);
		expect(session?.getActiveToolNames()).not.toContain("yield");
	});
	// A host policy hook that orders more work would displace the result with a prose turn.
	it("keeps stop hooks out while the result is owed, and asks them again afterwards", async () => {
		const mock = createMockModel({
			responses: [prose("It is 42."), yieldCall({ answer: "42" }), prose("later"), prose("after the hook")],
		});
		let asked = 0;
		const { session, run } = await start(mock, [
			pi => {
				pi.on("session_stop", () =>
					++asked === 1 ? { decision: "block", reason: "file an objective first" } : undefined,
				);
			},
		]);

		expect((await run(`/schema ${ANSWER} what is the answer?`)).result).toBe(block({ answer: "42" }));
		expect(asked).toBe(0);

		await session.prompt("and now?");
		await session.waitForRunEnd();
		expect(asked).toBeGreaterThan(0);
	});

	// A queued follow-up is a different request: it must not supply this command's result.
	it("runs a follow-up typed during the command after the result, as its own turn", async () => {
		const mock = createMockModel({
			handler: (_context, _options) => {
				if (mock.calls.length === 1) {
					void session?.followUp("unrelated: say hello");
					return prose("It is 42.");
				}
				return mock.calls.length === 2 ? yieldCall({ answer: "42" }) : prose("hello");
			},
		});
		const { session: live, run } = await start(mock);

		expect((await run(`/schema ${ANSWER} what is the answer?`)).result).toBe(block({ answer: "42" }));
		await live.waitForRunEnd();

		// The reminder for the schema turn comes before the follow-up, which runs without `yield`.
		const asked = mock.calls.map((_, call) => userTexts(mock, call).some(text => text.includes("say hello")));
		expect(asked).toEqual([false, false, true]);
		expect(offeredData(mock, 2)).toBeUndefined();
	});

	it("reads a quoted schema path relative to the session directory", async () => {
		const mock = createMockModel({ responses: [yieldCall({ answer: "42" })] });
		const { run } = await start(mock);
		await Bun.write(tempDir.join("answer schema.json"), ANSWER);

		const shown = await run('/schema "answer schema.json" what is the answer?');

		expect(shown.result).toBe(block({ answer: "42" }));
	});

	it.each([
		["no prompt", `/schema ${ANSWER}`, "Usage: /schema"],
		["a missing file", "/schema ./nope.json go", "/schema: cannot read"],
		["malformed JSON", "/schema {oops} go", "/schema: invalid JSON"],
	])("refuses %s before any model call", async (_name, input, message) => {
		const mock = createMockModel({ handler: prose("unused") });
		const { run } = await start(mock);

		expect((await run(input)).error).toContain(message);
		expect(mock.calls).toHaveLength(0);
	});

	it("is refused by a text host, which sends nothing to the model", async () => {
		const mock = createMockModel({ handler: prose("unused") });
		const { session, sessionManager, settings } = await start(mock);
		const output: string[] = [];

		const outcome = await executeAcpBuiltinSlashCommand(`/schema ${ANSWER} go`, {
			session,
			sessionManager,
			settings,
			cwd: tempDir.path(),
			output: line => {
				output.push(line);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});

		expect(outcome).toMatchObject({ failed: true });
		expect(output[0]).toContain("--schema");
		expect(mock.calls).toHaveLength(0);
	});
});

describe("splitSchemaArgs", () => {
	it("ends inline JSON at its own closing brace, braces and quotes inside strings included", () => {
		const schema = '{"type":"string","pattern":"^\\"}{$"}';
		expect(splitSchemaArgs(`${schema} return {this} exactly`)).toEqual({
			source: schema,
			text: "return {this} exactly",
		});
	});

	it("rejects an unterminated inline schema", () => {
		expect(splitSchemaArgs('{"type":"object" go')).toBeUndefined();
	});
});

describe("--schema", () => {
	it("parses like --output-schema", () => {
		expect(parseArgs(["--schema", ANSWER, "-p", "hi"]).outputSchema).toBe(ANSWER);
		expect(parseArgs([`--schema=${ANSWER}`, "-p", "hi"]).outputSchema).toBe(ANSWER);
	});

	it("reports a missing value", () => {
		expect(parseArgs(["--schema", "--print"]).invalidFlagValues).toEqual([
			expect.stringContaining("--schema requires"),
		]);
	});
});
it("does not let a stop hook displace the owed result", async () => {
	// Prose: the run settles with the result still owed, where the hooks used to fire.
	const mock = createMockModel({ responses: [prose("It is 42.")] });
	let asked = 0;
	({ session } = await createAgentSession({
		...bareSessionOptions(),
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated({ "retry.enabled": false, "compaction.enabled": false }),
		model: mock.model,
		outputSchema: JSON.parse(ANSWER),
		requireYieldTool: true,
		extensions: [
			pi => {
				pi.on("session_stop", () => {
					asked++;
					return undefined;
				});
			},
		],
	}));
	initializeRunnerForTest(session.extensionRunner);

	await session.prompt("what is the answer?");
	await session.waitForRunEnd();

	expect(asked).toBe(0);
});
