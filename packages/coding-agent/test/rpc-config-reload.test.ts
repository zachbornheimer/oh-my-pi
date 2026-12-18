import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";

/** Real CLI, real directory watcher, local provider: no user credentials or remote calls. */
describe("configuration reload over the public RPC entrypoint", () => {
	test("atomic replacement follows @slow, rejects invalid YAML once, and recovers", async () => {
		using dir = TempDir.createSync("omp-rpc-config-reload-");
		const first = "claude-sonnet-4-5";
		const second = "claude-haiku-4-5";
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "GET") {
					return Response.json({
						data: [first, second].map(id => ({
							id,
							type: "model",
							display_name: id,
							created_at: "2025-09-29T00:00:00Z",
						})),
						has_more: false,
					});
				}
				const body = (await request.json()) as { model: string };
				requests.push(body.model);
				const sse = [
					{
						type: "message_start",
						message: {
							id: `m${requests.length}`,
							type: "message",
							role: "assistant",
							model: body.model,
							content: [],
							usage: { input_tokens: 8 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
					{ type: "message_stop" },
				]
					.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
					.join("");
				return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
			},
		});
		const home = dir.path();
		const agentDir = join(home, ".omp/agent");
		const configPath = join(agentDir, "config.yml");
		const config = (model: string) =>
			`modelRoles:\n  slow: anthropic/${model}\ncompaction:\n  enabled: false\nretry:\n  enabled: false\n`;
		await Bun.write(configPath, config(first));
		await Bun.write(
			join(agentDir, "models.yml"),
			`providers:\n  anthropic:\n    baseUrl: http://127.0.0.1:${server.port}\n    apiKey: test-dummy-key\n`,
		);
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "../src/cli.ts"),
				"--mode",
				"rpc",
				"--no-ui",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-session",
				"--model",
				"@slow",
			],
			{
				cwd: home,
				env: {
					HOME: home,
					PATH: process.env.PATH,
					XDG_CONFIG_HOME: home,
					XDG_DATA_HOME: home,
					PI_CODING_AGENT_DIR: agentDir,
					PI_TEST_RUNTIME: "1",
					NO_COLOR: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderr = new Response(child.stderr).text();
		const lines = readLines(child.stdout, AbortSignal.timeout(15000));
		const decoder = new TextDecoder();
		const frames: Record<string, unknown>[] = [];
		async function receive(): Promise<Record<string, unknown>> {
			const line = await lines.next();
			if (line.done) throw new Error(`CLI exited: ${await stderr}`);
			const frame = JSON.parse(decoder.decode(line.value));
			frames.push(frame);
			return frame;
		}
		async function until(predicate: (frame: Record<string, unknown>) => boolean): Promise<void> {
			while (!predicate(await receive())) {}
		}
		let requestId = 0;
		async function prompt() {
			const id = String(++requestId);
			child.stdin.write(`${JSON.stringify({ type: "prompt", message: "Reply OK", id })}\n`);
			await child.stdin.flush();
			await until(frame => frame.type === "response" && frame.id === id && frame.success === true);
			await until(frame => frame.type === "session_settled");
		}
		const notice = (frame: Record<string, unknown>, text: string) =>
			frame.type === "notice" && String(frame.message).includes(text);
		try {
			await until(frame => frame.type === "ready");
			await prompt();
			expect(requests).toEqual([first]);
			await Bun.write(`${configPath}.new`, config(second));
			await fs.rename(`${configPath}.new`, configPath);
			await until(frame => notice(frame, `@slow → anthropic/${second}`));
			await prompt();
			expect(requests).toEqual([first, second]);
			await Bun.write(`${configPath}.new`, "modelRoles: [\n");
			await fs.rename(`${configPath}.new`, configPath);
			await until(frame => notice(frame, "previous config retained"));
			await prompt();
			expect(requests).toEqual([first, second, second]);
			expect(frames.filter(frame => notice(frame, "previous config retained"))).toHaveLength(1);
			await Bun.write(`${configPath}.new`, config(first));
			await fs.rename(`${configPath}.new`, configPath);
			await until(frame => notice(frame, `@slow → anthropic/${first}`));
			await prompt();
			expect(requests).toEqual([first, second, second, first]);
		} finally {
			child.kill();
			await child.exited;
			await lines.return?.(undefined);
			server.stop(true);
		}
	}, 20000);
});
