import { afterEach, expect, it, vi } from "bun:test";
import * as natives from "@oh-my-pi/pi-natives";
import * as utils from "@oh-my-pi/pi-utils";
import * as binary from "../../src/session/binary-hot-reload";
import { restartSessionBinary, PRINT_RESTART_EXIT_CODE_ENV, takePrintRestartExitCode } from "../../src/session/binary-restart";
import { runPrintMode } from "../../src/modes/print-mode";
import * as restart from "../../src/session/binary-restart";
import { runRootCommand } from "../../src/main";
import { parseArgs } from "../../src/cli/args";
import { fakePrintSession, assistantText } from "../helpers/ucodingagen17";

const newer = "/installs/new/omp";
afterEach(() => vi.restoreAllMocks());

it.each(["sdk", "rpc", "print"])("%s persists the same session before replacing the process", async mode => {
	const order: string[] = [];
	vi.spyOn(binary, "readBinaryReloadFacts").mockResolvedValue({ runningPath: "/old/omp", launchPath: newer, launchExecutable: true, enabled: true });
	vi.spyOn(utils.postmortem, "cleanup").mockImplementation(async () => { order.push("cleanup"); });
	vi.spyOn(utils.postmortem, "drainStdout").mockImplementation(async () => { order.push("drain"); });
	const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => { order.push("exec"); });
	const session = fakePrintSession({
		waitForIdle: async () => { order.push("idle"); },
		dispose: async () => { order.push("dispose"); },
		sessionManager: {
			ensureOnDisk: async () => { order.push("persist"); },
			flush: async () => { order.push("flush"); },
			getSessionFile: () => `/sessions/${mode}-same-id.jsonl`,
			isSessionOnDisk: () => true,
		},
	});
	await restartSessionBinary(session, mode === "print" ? 4 : undefined);
	expect(exec).toHaveBeenCalledTimes(1);
	expect(exec.mock.calls[0][0]).toBe(newer);
	expect(exec.mock.calls[0][1]).toContain(`/sessions/${mode}-same-id.jsonl`);
	expect(exec.mock.calls[0][1]).toContain("--resume");
	expect(exec.mock.calls[0][1]).not.toContain("--restore");
	if (mode === "print") expect(exec.mock.calls[0][2]?.[PRINT_RESTART_EXIT_CODE_ENV]).toBe("4");
	expect(order).toEqual(["idle", "persist", "flush", "dispose", "cleanup", "drain", "exec"]);
});

it("does not replace a session whose installed target was withdrawn before idle", async () => {
	vi.spyOn(binary, "readBinaryReloadFacts").mockResolvedValue({ runningPath: newer, launchPath: newer, launchExecutable: true, enabled: true });
	const exec = vi.spyOn(natives, "execReplace").mockImplementation(() => {});
	await restartSessionBinary(fakePrintSession());
	expect(exec).not.toHaveBeenCalled();
});

it("print waits for final output to drain and hands off its outcome without replay", async () => {
	vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
	const written = Promise.withResolvers<void>();
	let releaseOutput: (() => void) | undefined;
	const outputs: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
		outputs.push(String(args[0]));
		const callback = args.at(-1);
		if (String(args[0]).includes("final answer")) {
			releaseOutput = () => { if (typeof callback === "function") callback(); };
			written.resolve();
		} else if (typeof callback === "function") callback();
		return true;
	});
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const replacement = vi.spyOn(restart, "restartSessionBinary").mockResolvedValue();
	let prompts = 0;
	const session = fakePrintSession({
		stopObligations: [],
		prompt: async () => { prompts++; return true; },
		getLastAssistantMessage: () => assistantText("final answer"),
	});
	session.sessionManager.ensureOnDisk = async () => {};
	const run = runPrintMode(session, { mode: "text", initialMessage: "side-effecting prompt" });
	await written.promise;
	expect(replacement).not.toHaveBeenCalled();
	releaseOutput!();
	expect(await run).toBe(0);
	expect(replacement).toHaveBeenCalledWith(session, 0);
	expect(prompts).toBe(1);
	expect(outputs.join("")).toBe("final answer\n");
});

it("replacement print exits with its prior outcome before reading stdin or creating a session", async () => {
	const exit = new Error("replacement exited");
	process.env[PRINT_RESTART_EXIT_CODE_ENV] = "4";
	const processExit = vi.spyOn(process, "exit").mockImplementation(() => { throw exit; });
	const argv = ["-p", "--restore", "/same-id.jsonl"];
	await expect(runRootCommand(parseArgs(argv), argv)).rejects.toBe(exit);
	expect(processExit).toHaveBeenCalledWith(4);
	expect(process.env[PRINT_RESTART_EXIT_CODE_ENV]).toBeUndefined();
});

it("consumes print completion exactly once and rejects invalid status codes", () => {
	const env = { [PRINT_RESTART_EXIT_CODE_ENV]: "3" };
	expect(takePrintRestartExitCode(env)).toBe(3);
	expect(takePrintRestartExitCode(env)).toBeUndefined();
	expect(takePrintRestartExitCode({ [PRINT_RESTART_EXIT_CODE_ENV]: "256" })).toBeUndefined();
});
