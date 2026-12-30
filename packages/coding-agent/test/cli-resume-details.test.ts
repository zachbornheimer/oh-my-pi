import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const TIMESTAMP = "2026-06-01T00:00:00.000Z";

/** The throwaway session store one test's CLI runs read. */
function storeUrl(temp: TempDir): string {
	return `sqlite://${temp.join("sessions.sqlite")}`;
}

async function withStore<T>(temp: TempDir, use: (storage: SqlSessionStorage) => Promise<T>): Promise<T> {
	const client = new SQL(storeUrl(temp));
	try {
		const storage = await SqlSessionStorage.create({ client });
		const result = await use(storage);
		await storage.drain();
		return result;
	} finally {
		await client.end();
	}
}

/** Appends one user prompt to the session stored at `file`. */
async function appendPrompt(temp: TempDir, file: string, text: string): Promise<void> {
	await withStore(temp, async storage => {
		const entry = {
			type: "message",
			id: "extra",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: text, timestamp: Date.now() },
		};
		await storage.writeText(file, `${await storage.readText(file)}${JSON.stringify(entry)}\n`);
	});
}

async function runDetails(temp: TempDir, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const home = temp.join("home");
	const env = {
		PATH: Bun.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: Bun.env.TMPDIR,
		NO_COLOR: "1",
		PI_TEST_RUNTIME: "1",
		SESSIONS_DB_URL: storeUrl(temp),
	};
	const flags = ["--no-title", "--no-lsp", "--no-extensions", ...args];
	const result = await Bun.$`${process.execPath} ${cliEntry} ${flags}`.cwd(temp.path()).env(env).quiet().nothrow();
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

async function writeSession(
	temp: TempDir,
	file: string,
	cwd: string,
	lastStopReason: "stop" | "toolUse",
): Promise<void> {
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
	const transcript = `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
	await withStore(temp, storage => storage.writeText(file, transcript));
}

describe("omp --resume <session> --details", () => {
	test("reports name, directory, goal, end state and last exchange without opening the session", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const file = temp.join("saved.jsonl");
		await writeSession(temp, file, "/work/project", "stop");
		const before = await withStore(temp, storage => storage.readText(file));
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
		expect(await withStore(temp, storage => storage.readText(file))).toBe(before);
	});

	test("a path describes the newest copy resume would open", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const original = temp.join("2026-06-01T00-00-00-000Z_0aa11bb2-0000-4000-8000-000000000001.jsonl");
		const moved = temp.join("2026-06-02T00-00-00-000Z_0aa11bb2-0000-4000-8000-000000000002.jsonl");
		await writeSession(temp, original, "/work/project", "stop");
		await withStore(temp, async storage => {
			const copy = (await storage.readText(original)).replace(
				'"id":"0aa11bb2-0000-4000-8000-000000000001"',
				'"id":"0aa11bb2-0000-4000-8000-000000000002","continuationOf":"0aa11bb2-0000-4000-8000-000000000001"',
			);
			await storage.writeText(moved, copy);
		});
		await appendPrompt(temp, moved, "Carry on in the sibling.");
		const { code, out } = await runDetails(temp, "--resume", original, "--details");
		expect(code).toBe(0);
		expect(out).toContain("Id:         0aa11bb2-0000-4000-8000-000000000002");
	});

	test("terminal control sequences in a prompt are not replayed", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const file = temp.join("escapes.jsonl");
		await writeSession(temp, file, "/work/project", "stop");
		await appendPrompt(temp, file, "clear \x1b[2J and copy \x1b]52;c;aGk=\x07 now");
		const { code, out } = await runDetails(temp, "--resume", file, "--details");
		expect(code).toBe(0);
		expect(out).toContain("and copy");
		expect(out).not.toContain("\x1b");
	});

	test("an unfinished turn reads as interrupted", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const file = temp.join("cut-off.jsonl");
		await writeSession(temp, file, "/work/project", "toolUse");
		const { code, out } = await runDetails(temp, "--resume", file, "--details");
		expect(code).toBe(0);
		expect(out).toContain("End state:  interrupted");
	});

	test("an unknown session exits 1 and names the key", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const { code, err } = await runDetails(temp, "--resume", "zzzz-no-such-session", "--details");
		expect(code).toBe(1);
		expect(err).toContain('Session "zzzz-no-such-session" not found.');
	});

	test("--details without a session is a usage error", async () => {
		using temp = TempDir.createSync("@omp-resume-details-");
		const { code, err } = await runDetails(temp, "--details");
		expect(code).not.toBe(0);
		expect(err).toContain("--details needs a session");
	});
});
