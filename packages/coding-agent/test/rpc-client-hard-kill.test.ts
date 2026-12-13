import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "../src/modes/rpc/rpc-client";
import { appendHardKillExit } from "../src/session/hard-kill-record";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";

const cliPath = path.resolve(import.meta.dir, "../src/cli.ts");

test("real local RPC child is reaped with a SIGKILL record before cleanup resolves, without getState", async () => {
	using temp = TempDir.createSync("rpc-hard-kill-");
	const spawn = ptree.spawn;
	let child: ptree.ChildProcess | undefined;
	const capture = spyOn(ptree, "spawn").mockImplementation((...args) => {
		const proc = spawn(...args);
		child = proc;
		return proc;
	});
	const client = new RpcClient({
		cliPath,
		cwd: temp.path(),
		sessionDir: temp.join("sessions"),
		args: ["--no-extensions", "--no-skills"],
		env: {
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			PI_NO_TITLE: "1",
		},
	});
	try {
		await client.start();
		capture.mockRestore();
		const files = await fs.readdir(temp.join("sessions"));
		const file = temp.join(
			"sessions",
			files.find(name => name.endsWith(".jsonl"))!,
		);
		const pid = child!.pid;
		child!.proc.kill("SIGKILL");
		await child!.exited.catch(() => {});
		await client.stop();
		const text = await Bun.file(file).text();
		const exits = text
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(entry => entry.customType === "session_exit");
		expect(exits).toHaveLength(1);
		expect(exits[0].data).toMatchObject({ reason: "sigkill", kind: "signal", signal: 9, pid });
		expect(appendHardKillExit(file, { ownerAlive: false, cause: { kind: "signal", signal: 9 }, pid }).skip).toBe(
			"already-recorded",
		);
		expect(await Bun.file(file).text()).toBe(text);
	} finally {
		capture.mockRestore();
		await client.stop();
	}
}, 45_000);
