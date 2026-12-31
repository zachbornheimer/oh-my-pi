import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseArgs } from "./cli/args";
import { clearOmpExtensionCliRoots } from "./discovery/omp-extension-roots";
import {
	disposeSessionQuietly,
	normalizeContinueSessionArgs,
	normalizeSessionIdArg,
	runRootCommand,
	SessionResolutionError,
	writeStartupNotice,
} from "./main.owner";

const SESSION_ID = "019e84ed-b4cc-7000-9c87-5afe6df992c1";

afterEach(() => {
	vi.restoreAllMocks();
	clearOmpExtensionCliRoots();
});

describe("writeStartupNotice", () => {
	it("writes plain launches to stdout, and structured-output launches to stderr", () => {
		let stdout = "";
		let stderr = "";
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			stdout += String(chunk);
			return true;
		}) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		}) as never);

		writeStartupNotice({ mode: "text" }, "plain\n");
		writeStartupNotice({ mode: "json" }, "json\n");
		writeStartupNotice({ mode: "text", outputSchema: "schema.json" }, "schema\n");

		expect(stdout).toBe("plain\n");
		expect(stderr).toBe("json\nschema\n");
	});
});

describe("disposeSessionQuietly", () => {
	it("settles when dispose rejects and still calls dispose once", async () => {
		let calls = 0;
		const session = {
			dispose: async () => {
				calls += 1;
				throw new Error("dispose failed");
			},
		};
		await expect(disposeSessionQuietly(session as never)).resolves.toBeUndefined();
		expect(calls).toBe(1);
	});
});

describe("normalizeContinueSessionArgs", () => {
	it("turns a lone UUID prompt after --continue into the resumed session id", () => {
		const parsed = parseArgs(["-c", SESSION_ID]);
		expect(parsed).toMatchObject({ continue: true, messages: [SESSION_ID] });

		normalizeContinueSessionArgs(parsed);

		expect(parsed).toMatchObject({ continue: false, resume: SESSION_ID, messages: [] });
	});

	it("leaves a non-UUID prompt, extra prompts, and an explicit resume untouched", () => {
		const notId = parseArgs(["--continue", "fix the tests"]);
		normalizeContinueSessionArgs(notId);
		expect(notId).toMatchObject({ continue: true, messages: ["fix the tests"] });
		expect(notId.resume).toBeUndefined();

		const extra = parseArgs(["--continue", SESSION_ID, "and explain"]);
		normalizeContinueSessionArgs(extra);
		expect(extra).toMatchObject({ continue: true, messages: [SESSION_ID, "and explain"] });
		expect(extra.resume).toBeUndefined();

		const explicit = parseArgs(["--continue", "--resume", "other", SESSION_ID]);
		normalizeContinueSessionArgs(explicit);
		expect(explicit).toMatchObject({ continue: true, resume: "other" });
	});

	it("falls back to the raw --continue successor when flags made the parse ambiguous", () => {
		const parsed = parseArgs(["--continue", "--bogus", "--", SESSION_ID]);
		parsed.messages = [SESSION_ID];
		parsed.unrecognizedFlags = ["--bogus"];

		normalizeContinueSessionArgs(parsed, ["--continue", SESSION_ID]);

		expect(parsed).toMatchObject({ continue: false, resume: SESSION_ID, messages: [] });
	});
});

describe("normalizeSessionIdArg", () => {
	it("rejects combining --session-id with --resume", async () => {
		const parsed = parseArgs(["--session-id", SESSION_ID, "--resume", "abc"]);
		await expect(normalizeSessionIdArg(parsed, process.cwd())).rejects.toBeInstanceOf(SessionResolutionError);
		await expect(normalizeSessionIdArg(parsed, process.cwd())).rejects.toThrow(
			"--session-id cannot be combined with --continue, --resume, or --restore",
		);
	});
});

describe("runRootCommand --inject argument contract", () => {
	async function runInjectFailure(argv: string[]): Promise<{ exitCode: unknown; stderr: string }> {
		const exitError = new Error("process.exit");
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError;
		}) as never);
		let stderr = "";
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		}) as never);
		const args = [...argv, "--cwd", process.cwd()];
		await expect(runRootCommand(parseArgs(args), args)).rejects.toBe(exitError);
		expect(exitSpy).toHaveBeenCalledTimes(1);
		return { exitCode: exitSpy.mock.calls[0]?.[0], stderr };
	}

	it.each([
		["without --resume", ["--inject", "hello"]],
		["with bare --resume", ["--inject", "--resume", "--print", "hello"]],
		["without a prompt", ["--inject", "--resume", "abc"]],
		["with an @file argument", ["--inject", "--resume", "abc", "@notes.md"]],
	])("fails with a usage message %s", async (_case, argv) => {
		const { exitCode, stderr } = await runInjectFailure(argv);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("Error: --inject needs --resume <session> and a text prompt (no @file arguments)");
	});

	it("fails with exit code 2 when an unrecognized flag is present", async () => {
		const { exitCode, stderr } = await runInjectFailure(["--inject", "--resume", "abc", "--modle", "opus", "hello"]);
		expect(exitCode).toBe(2);
		expect(stderr).toContain("unknown flag: --modle");
	});
});
