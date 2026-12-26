import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const TIMESTAMP = "2026-06-01T00:00:00.000Z";

async function runDetails(temp: TempDir, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const home = temp.join("home");
	const proc = Bun.spawn([process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", ...args], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: Bun.env.TMPDIR,
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
	return { code, out, err };
}

async function writeSession(file: string, cwd: string, lastStopReason: "stop" | "toolUse"): Promise<void> {
	const goal = {
		id: "g1",
		objective: "Ship the details flag",
		status: "active",
		tokenBudget: 5000,
		tokensUsed: 1200,
		timeUsedSeconds: 3725,
		createdAt: 1,
		updatedAt: 2,
	};
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const content =
		lastStopReason === "stop"
			? [{ type: "text", text: "Done: flag shipped." }]
			: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }];
	const assistant = {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "p",
		model: "m",
		usage,
		stopReason: lastStopReason,
		timestamp: 1,
	};
	const entries: unknown[] = [
		{
			type: "session",
			version: 3,
			id: "0aa11bb2-0000-4000-8000-000000000001",
			title: "Details fixture",
			timestamp: TIMESTAMP,
			cwd,
		},
		{ type: "mode_change", id: "m1", parentId: null, timestamp: TIMESTAMP, mode: "goal", data: { goal } },
		{
			type: "message",
			id: "u1",
			parentId: "m1",
			timestamp: TIMESTAMP,
			message: { role: "user", content: "Add the flag.", timestamp: 1 },
		},
		{ type: "message", id: "a1", parentId: "u1", timestamp: TIMESTAMP, message: assistant },
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
}

describe("omp --resume <session> --details", () => {
	test("reports name, directory, goal, end state and last exchange without opening the session", async () => {
		using temp = TempDir.createSync("omp-resume-details-");
		const file = temp.join("saved.jsonl");
		await writeSession(file, "/work/project", "stop");
		const before = await Bun.file(file).text();
		const { code, out } = await runDetails(temp, "--resume", file, "--details");
		expect(code).toBe(0);
		expect(out).toContain("Name:       Details fixture");
		expect(out).toContain("Directory:  /work/project");
		expect(out).toContain("Goal:       Ship the details flag");
		expect(out).toContain("Goal state: active, 1200 tokens of 5000, 1h 2m 5s");
		expect(out).toContain("End state:  complete");
		expect(out).toContain("Last asked: Add the flag.");
		expect(out).toContain("Last reply: Done: flag shipped.");
		expect(out).toContain("1 prompts, 1 replies");
		expect(await Bun.file(file).text()).toBe(before);
	});

	test("an unfinished turn reads as interrupted", async () => {
		using temp = TempDir.createSync("omp-resume-details-");
		const file = temp.join("cut-off.jsonl");
		await writeSession(file, "/work/project", "toolUse");
		const { code, out } = await runDetails(temp, "--resume", file, "--details");
		expect(code).toBe(0);
		expect(out).toContain("End state:  interrupted");
	});

	test("an unknown session exits 1 and names the key", async () => {
		using temp = TempDir.createSync("omp-resume-details-");
		const { code, err } = await runDetails(temp, "--resume", "zzzz-no-such-session", "--details");
		expect(code).toBe(1);
		expect(err).toContain('Session "zzzz-no-such-session" not found.');
	});

	test("--details without a session is a usage error", async () => {
		using temp = TempDir.createSync("omp-resume-details-");
		const { code, err } = await runDetails(temp, "--details");
		expect(code).not.toBe(0);
		expect(err).toContain("--details needs a session");
	});
});
