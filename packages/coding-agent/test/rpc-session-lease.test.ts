import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

describe("RPC get_session_lease", () => {
	let client: RpcClient;
	let temp: TempDir;

	beforeEach(async () => {
		temp = TempDir.createSync("@omp-rpc-lease-");
		const directory = temp.path();
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts"), directory],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
	});

	afterEach(async () => {
		await client.stop();
		await temp.remove();
	});

	// SQL transcripts do not acquire file ownership leases. Probe a lease held by the parent process.
	test("reports an id leased by another process as held, then free after release", async () => {
		await client.promptAndWait("first");
		const { sessionId } = await client.getState();
		const lease = tryAcquireSessionLease(sessionId);
		expect(lease).not.toBeNull();
		try {
			expect(await client.getSessionLease([sessionId, `free-${sessionId}`, "../../etc/passwd", ""])).toEqual({
				held: [sessionId],
				unknown: [],
			});
		} finally {
			lease?.release();
		}
		expect(await client.getSessionLease([sessionId])).toEqual({ held: [], unknown: [] });
	}, 30_000);

	test("rejects sessionIds that are not an array of strings", async () => {
		expect(await rejectionOf(client.getSessionLease(["ok", 7] as unknown as string[]))).toMatchObject({
			message: expect.stringMatching(/sessionIds must be an array of strings/),
		});
	}, 30_000);
});
