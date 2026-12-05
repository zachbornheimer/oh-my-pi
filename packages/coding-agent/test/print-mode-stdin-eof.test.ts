import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/**
 * Runs `omp -p` against a scripted OpenAI-compatible server whose first request answers with one
 * non-pty `bash` call, every later one with text. The bash tool must hand the child an end-of-file
 * stdin (the null device, or a pipe whose writer is already closed) so a command that reads stdin
 * (`cat`, `read`, a bare `sqlite3`) returns at once instead of blocking until its deadline.
 *
 * Returns the bash tool result the model received.
 */
async function runBashCall(command: string): Promise<{ exitCode: number; toolResult: string | undefined }> {
	using tempDir = TempDir.createSync("@omp-print-stdin-eof-");
	let toolResult: string | undefined;
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages } = (await request.json()) as { messages: Array<{ role: string; content: unknown }> };
			const tool = messages.find(message => message.role === "tool");
			let body: string;
			if (tool) {
				toolResult ??= typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
				body = chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop");
			} else {
				const call = {
					index: 0,
					id: "call_1",
					type: "function",
					function: { name: "bash", arguments: JSON.stringify({ command, timeout: 10 }) },
				};
				body = chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls");
			}
			return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 }],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
				async: { printWake: false },
				// Background fast so the RED case (a blocked read) ends the run instead of hanging it.
				bash: { autoBackground: { enabled: true, thresholdMs: 500 } },
			}),
		);
		const proc = Bun.spawn([process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", "run it"], {
			cwd: tempDir.path(),
			env: {
				PATH: process.env.PATH,
				HOME: tempDir.join("home"),
				USERPROFILE: tempDir.join("home"),
				TMPDIR: process.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
			},
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		const exitCode = await proc.exited;
		return { exitCode, toolResult };
	} finally {
		server.stop(true);
	}
}

describe("print mode non-pty bash stdin", () => {
	test("gives a non-pty child end-of-file on stdin", async () => {
		const { exitCode, toolResult } = await runBashCall("cat; echo rc=$?");
		expect(exitCode).toBe(0);
		expect(toolResult).toContain("rc=0");
		expect(toolResult).not.toContain("[backgrounded");
	}, 60_000);
});
