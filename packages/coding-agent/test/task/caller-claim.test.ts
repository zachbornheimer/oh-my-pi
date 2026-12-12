// Contract (ZYS-13106): a spawn made from a worktree the caller already claims in atask edits that worktree under the
// caller's claim. It files no second objective, claims nothing, and leaves verification with the caller.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { callerAtaskClaim } from "@oh-my-pi/pi-coding-agent/task/atask";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent } from "../helpers/Ucodingagen10";

const ENV_KEYS = ["ATASK_BIN", "ATASK_FIXTURE", "ATASK_HAS_CLAIM", "OMP_ATASK_STATE_DIR", "ATASK_DB", "ATASK_DB_URL"];
const saved = new Map(ENV_KEYS.map(key => [key, process.env[key]]));

// Mirrors the real CLI: `show` with no id answers only inside a live claim; any other command is recorded.
const CLI_FIXTURE = `
const file = process.env.ATASK_FIXTURE;
let board;
try { board = await Bun.file(file).json(); } catch { board = { calls: [] }; }
const args = process.argv.slice(2).filter(arg => arg !== '--json');
board.calls.push({ args, cwd: process.cwd() });
await Bun.write(file, JSON.stringify(board));
if (args[0] === 'show' && args.length === 1) {
  if (process.env.ATASK_HAS_CLAIM === '1') {
    console.log(JSON.stringify({ ok: true, result: { id: 'at-parent', status: 'claimed', attempt: { lease_active: true, workspace: process.cwd() } } }));
  } else {
    console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'usage: a task ID is required outside an active claim' } }));
    process.exitCode = 1;
  }
} else {
  console.log(JSON.stringify({ ok: false, error: { message: 'unexpected command' } }));
  process.exitCode = 1;
}
`;

let directory: string;
let worktree: string;
let fixture: string;

async function calls(): Promise<{ args: string[]; cwd: string }[]> {
	return (await Bun.file(fixture).json()).calls;
}

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-caller-claim-"));
	worktree = await fs.realpath(await fs.mkdtemp(path.join(directory, "wt-")));
	fixture = path.join(directory, "board.json");
	const binary = path.join(directory, "atask-fixture");
	await Bun.write(binary, `#!${process.execPath}\n${CLI_FIXTURE}`);
	await fs.chmod(binary, 0o700);
	process.env.ATASK_BIN = binary;
	process.env.ATASK_FIXTURE = fixture;
	process.env.OMP_ATASK_STATE_DIR = directory;
	process.env.ATASK_DB = path.join(directory, "isolated.db");
	delete process.env.ATASK_DB_URL;
	process.env.ATASK_HAS_CLAIM = "1";
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		const value = saved.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await fs.rm(directory, { recursive: true, force: true });
});

describe("callerAtaskClaim", () => {
	it("returns the claim the cwd resolves to", async () => {
		expect(await callerAtaskClaim(worktree)).toEqual({ taskId: "at-parent", workspace: worktree });
	});

	it("returns nothing outside a live claim", async () => {
		process.env.ATASK_HAS_CLAIM = "0";
		expect(await callerAtaskClaim(worktree)).toBeUndefined();
	});

	it("returns nothing when atask is not installed", async () => {
		process.env.ATASK_BIN = path.join(directory, "missing-atask");
		expect(await callerAtaskClaim(worktree)).toBeUndefined();
	});
});

describe("task spawn under the caller's claim", () => {
	const agent = testAgent();

	async function spawn(params: Record<string, unknown>) {
		mockDiscovery([agent]);
		const workerCwds: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			workerCwds.push(options.cwd);
			// The worker's bounded real edit, in the workspace it was handed.
			await Bun.write(path.join(options.cwd, "scratch.txt"), "edited by worker\n");
			return taskResult(options.id ?? "?", agent.name);
		});
		const tool = await TaskTool.create(
			taskSession({ "task.isolation.enabled": false, "task.batch": false }, { cwd: worktree }),
		);
		const result = await tool.execute("tc", {
			agent: agent.name,
			task: "Append a line.",
			solutionSpace: "one edit",
			...params,
		});
		return { result, workerCwds };
	}

	it.each([
		{ label: "no ataskId, proof or regression", params: {} },
		{ label: "the caller's own ataskId", params: { ataskId: "at-parent" } },
		{
			label: "proof and regression only",
			params: { proof: "run: test -f scratch.txt", regression: "run: test -d ." },
		},
	])("edits the claimed worktree with $label and files no objective", async ({ params }) => {
		const { result, workerCwds } = await spawn(params);
		expect(result.isError).not.toBe(true);
		expect(workerCwds).toEqual([worktree]);
		expect(await Bun.file(path.join(worktree, "scratch.txt")).text()).toBe("edited by worker\n");
		for (const call of await calls()) expect(call.args).toEqual(["show"]);
	});

	it("without a claim still refuses and names the caller's ataskId remedy", async () => {
		process.env.ATASK_HAS_CLAIM = "0";
		const { result, workerCwds } = await spawn({});
		expect(result.isError).toBe(true);
		expect(workerCwds).toEqual([]);
		expect(taskText(result)).toContain("pass that claim's ataskId");
	});
});
