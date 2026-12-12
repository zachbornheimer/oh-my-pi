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

const ENV_KEYS = ["ATASK_BIN", "ATASK_FIXTURE", "ATASK_HAS_CLAIM", "ATASK_LIST", "ATASK_LOG", "OMP_ATASK_STATE_DIR", "ATASK_DB", "ATASK_DB_URL"];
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
	delete process.env.ATASK_LIST;
	delete process.env.ATASK_LOG;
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

// ZYS-14088: a session the harness starts holds a claim its own environment cannot resolve — `atask show` answers only
// inside an active claim, and atask hands a spawned session no claim identity of its own — so the claim is read from
// the board: the one claimed task whose attempt workspace is this directory.
describe("callerAtaskClaim without the session's own claim identity", () => {
	const boardClaim = (id: string, workspace: string, overrides: Record<string, unknown> = {}) => [
		{ id, status: "claimed", attempt: { lease_active: true, workspace, ...overrides } },
	];

	// The real CLI answers `show` with the refusal a claim-less worker session gets, and `list open` with the board.
	async function claimlessSession(tasks: unknown[]): Promise<void> {
		process.env.ATASK_HAS_CLAIM = "0";
		process.env.ATASK_LIST = JSON.stringify(tasks);
		process.env.ATASK_LOG = path.join(directory, "board-calls.log");
		const script = [
			"const fs = require(\"node:fs\");",
			"const args = process.argv.slice(2).filter(a => a !== '--json');",
			"fs.appendFileSync(process.env.ATASK_LOG, args.join(\" \") + \"\\n\");",
			"const tasks = JSON.parse(process.env.ATASK_LIST || \"[]\");",
			"if (args[0] === 'list') {",
			"  console.log(JSON.stringify({ ok: true, result: { tasks } }));",
			"} else if (args[0] === 'show') {",
			"  console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'usage: a task ID is required outside an active claim' } }));",
			"  process.exitCode = 1;",
			"} else {",
			"  console.log(JSON.stringify({ ok: false, error: { message: 'unexpected command' } }));",
			"  process.exitCode = 1;",
			"}",
		].join("\n");
		const binary = path.join(directory, "atask-board-fixture");
		await Bun.write(binary, "#!" + process.execPath + "\n" + script);
		await fs.chmod(binary, 0o700);
		process.env.ATASK_BIN = binary;
	}

	async function boardCalls(): Promise<string[]> {
		return (await Bun.file(process.env.ATASK_LOG as string).text())
			.trim()
			.split("\n")
			.filter(Boolean);
	}

	it("resolves the claim the board reports for the cwd", async () => {
		await claimlessSession(boardClaim("at-parent", worktree));
		expect(await callerAtaskClaim(worktree)).toEqual({ taskId: "at-parent", workspace: worktree });
		expect(await boardCalls()).toEqual(["show", "list open"]);
	});

	it("adopts nothing for another worktree's claim", async () => {
		const other = await fs.realpath(await fs.mkdtemp(path.join(directory, "wt-")));
		await claimlessSession(boardClaim("at-other", other));
		expect(await callerAtaskClaim(worktree)).toBeUndefined();
	});

	it("adopts neither of two live claims on one worktree", async () => {
		await claimlessSession([...boardClaim("at-parent", worktree), ...boardClaim("at-second", worktree)]);
		expect(await callerAtaskClaim(worktree)).toBeUndefined();
	});

	it("ignores a claim whose lease has ended", async () => {
		await claimlessSession(boardClaim("at-parent", worktree, { lease_active: false }));
		expect(await callerAtaskClaim(worktree)).toBeUndefined();
	});

	it("still resolves the session's own claim first, without asking the board", async () => {
		expect(await callerAtaskClaim(worktree)).toEqual({ taskId: "at-parent", workspace: worktree });
		for (const call of await calls()) expect(call.args).toEqual(["show"]);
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

	it("edits the claimed worktree when only the board resolves the caller's claim", async () => {
		const script = [
			"const args = process.argv.slice(2).filter(a => a !== '--json');",
			"if (args[0] === 'list') { console.log(JSON.stringify({ ok: true, result: { tasks: JSON.parse(process.env.ATASK_LIST || \"[]\") } })); }",
			"else { console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'usage: a task ID is required outside an active claim' } })); process.exitCode = 1; }",
		].join("\n");
		const binary = path.join(directory, "atask-board-only");
		await Bun.write(binary, "#!" + process.execPath + "\n" + script);
		await fs.chmod(binary, 0o700);
		process.env.ATASK_BIN = binary;
		process.env.ATASK_HAS_CLAIM = "0";
		process.env.ATASK_LIST = JSON.stringify([
			{ id: "at-parent", status: "claimed", attempt: { lease_active: true, workspace: worktree } },
		]);
		const { result, workerCwds } = await spawn({ ataskId: "at-parent" });
		expect(result.isError).not.toBe(true);
		expect(workerCwds).toEqual([worktree]);
		expect(await Bun.file(path.join(worktree, "scratch.txt")).text()).toBe("edited by worker\n");
	});

	it("without a claim still refuses and names the caller's ataskId remedy", async () => {
		process.env.ATASK_HAS_CLAIM = "0";
		const { result, workerCwds } = await spawn({});
		expect(result.isError).toBe(true);
		expect(workerCwds).toEqual([]);
		expect(taskText(result)).toContain("pass that claim's ataskId");
	});
});

// ZYS-13880: a batch's top-level ataskId/proof/regression apply to every item that omits its own.
describe("batch top-level atask fields", () => {
	const agent = testAgent();

	async function spawnBatch(params: Record<string, unknown>) {
		mockDiscovery([agent]);
		const spawns: { taskId?: string }[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			spawns.push(options as { taskId?: string });
			return taskResult(options.id ?? "?", agent.name);
		});
		const tool = await TaskTool.create(
			taskSession({ "task.isolation.enabled": false, "task.batch": true }, { cwd: worktree }),
		);
		const result = await tool.execute("tc", params);
		return { result, spawns };
	}

	const item = { name: "Slice", agent: agent.name, task: "Append a line.", solutionSpace: "one edit" };

	it("carries a top-level ataskId into every item's preflight", async () => {
		const { result, spawns } = await spawnBatch({
			context: "Shared context.",
			ataskId: "at-parent",
			tasks: [item, { ...item, name: "SliceB" }],
		});
		expect(result.isError).not.toBe(true);
		expect(spawns).toHaveLength(2);
	});

	it("carries top-level proof and regression into every item's preflight", async () => {
		const { result, spawns } = await spawnBatch({
			context: "Shared context.",
			proof: "run: test -f scratch.txt",
			regression: "run: test -d .",
			tasks: [item],
		});
		expect(result.isError).not.toBe(true);
		expect(spawns).toHaveLength(1);
	});

	it("keeps an item's own atask fields over the top-level value", async () => {
		// The caller's claim is at-parent. An item naming a different objective keeps its own value, so the
		// top-level ataskId must not satisfy preflight for it and the spawn is refused.
		const { result, spawns } = await spawnBatch({
			context: "Shared context.",
			ataskId: "at-parent",
			tasks: [{ ...item, ataskId: "at-other" }],
		});
		expect(result.isError).toBe(true);
		expect(spawns).toEqual([]);
		expect(taskText(result)).toContain("pass that claim's ataskId");
	});

	it("refuses a batch with none of the three anywhere, unchanged", async () => {
		process.env.ATASK_HAS_CLAIM = "0";
		const { result, spawns } = await spawnBatch({ context: "Shared context.", tasks: [item] });
		expect(result.isError).toBe(true);
		expect(spawns).toEqual([]);
		expect(taskText(result)).toBe(
			"Task requires an existing ataskId or both proof and regression check specifications. To edit the worktree this session already claims, pass that claim's ataskId (or omit all three while the claim is live) so the worker reuses it; do not invent checks",
		);
	});
});
