import { afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const extensions = process.env.OMP_FIXTURE_EXTENSIONS;
const integration = extensions ? test : test.skip;
beforeAll(async () => {
	await Settings.init({ inMemory: true });
});
const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

integration("native write plus installed syntax policies and stop decision", async () => {
	const { syntaxOfWrittenFile } = await import(`${extensions}/write-rules.ts`);
	const { registerInLockPolicy, unregisterInLockPolicy } = await import(`${extensions}/file-edit/in_lock_policy.ts`);
	const { setup, finish, expectAllowed, expectBlocked } = await import(`${extensions}/file-edit/hooks_harness.ts`);
	const { isolate, cleanup } = await import(`${extensions}/file-edit/test_support.ts`);
	const { syntaxGate } = await import(`${extensions}/hooks/syntax_gate.ts`);
	await isolate();
	registerInLockPolicy("write", "integration-syntax", syntaxOfWrittenFile);
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "fixture-native-integration-"));
	dirs.push(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "a", path: path.join(cwd, "a.log") }),
		settings: Settings.isolated(),
		enableLsp: false,
	};
	const tool = new WriteTool(session);
	const h = await setup(cwd, "combined-fixture-session");
	const written: { path: string; content: string; invalid: boolean }[] = [];
	try {
		for (const [name, content] of [
			["bad.json", "{\n"],
			["bad.yaml", 'key: "unterminated\n'],
		]) {
			const file = path.join(cwd, name!);
			for (const invalid of [undefined, false]) {
				expectBlocked(
					await h.call("write", { path: file, content, ...(invalid === undefined ? {} : { invalid }) }),
					/would not parse after this change; nothing was written/,
				);
				await expect(fs.readFile(file)).rejects.toThrow();
			}
			const args = tool.parameters.assert({ path: file, content: content!, invalid: true });
			expectAllowed(await h.call("write", args, name));
			const result = await tool.execute(name!, args);
			expect(result.content.some(block => block.type === "text" && block.text.includes("Successfully wrote"))).toBe(
				true,
			);
			await finish(h, "write", name, "Successfully wrote");
			expect(await fs.readFile(file)).toEqual(Buffer.from(content!));
			const parser = name!.endsWith("json")
				? "import json,sys; json.load(open(sys.argv[1]))"
				: "import yaml,sys; yaml.safe_load(open(sys.argv[1]))";
			expect(Bun.spawnSync(["python3", "-c", parser, file]).exitCode).not.toBe(0);
			written.push(args as { path: string; content: string; invalid: boolean });
		}
		const verdict = await syntaxGate({
			hook: "onStop",
			stage: "session_stop",
			subagent: false,
			event: {},
			signal: new AbortController().signal,
			ctx: {
				...h.ctx,
				sessionManager: {
					...h.ctx.sessionManager,
					getBranch: () => [
						{
							timestamp: "t0",
							message: { role: "user", content: [{ type: "text", text: "author malformed fixtures" }] },
						},
						{
							timestamp: "t1",
							message: {
								role: "assistant",
								content: written.map(args => ({ type: "toolCall", name: "write", arguments: args })),
							},
						},
					],
				},
			},
		});
		expect(verdict.kind).toBe("pass");
	} finally {
		unregisterInLockPolicy("write", "integration-syntax");
		await cleanup();
	}
});
