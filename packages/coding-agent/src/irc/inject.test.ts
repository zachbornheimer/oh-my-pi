import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IsolatedDaemon, waitFor } from "../../test/fixtures/daemon-harness";
import { startPeer, stopPeers } from "../../test/fixtures/inject-peer";
import { getAgentDir, getProjectDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { tryAcquireSessionLease } from "../session/lease-client";
import { computeDefaultSessionDirAsync } from "../session/session-paths";
import { FileSessionStorage } from "../session/session-storage";
import { injectAttribution, injectIntoRunningSession } from "./inject";

setDefaultTimeout(120_000);

async function writeSessionFile(dir: string, id: string, options: { continuationOf?: string } = {}): Promise<string> {
	const file = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	const header = {
		type: "session",
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: dir,
		...(options.continuationOf ? { continuationOf: options.continuationOf } : {}),
	};
	const turn = {
		type: "message",
		id: `${id}-turn`,
		timestamp: "2026-01-01T00:00:01.000Z",
		message: { role: "user", content: "seed", timestamp: 1 },
	};
	await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(turn)}\n`);
	return file;
}

const leases: Array<{ release(): void }> = [];
const originalOmpcode = process.env.OMPCODE;
let stdout = "";
let stderr = "";
let tempRoot = "";
let harness: IsolatedDaemon | undefined;

describe("injectAttribution", () => {
	it("attributes a prompt typed in an interactive terminal to the user", () => {
		expect(injectAttribution({}, true)).toBe("user");
	});

	it("attributes a prompt from a non-interactive stdin to the agent", () => {
		expect(injectAttribution({}, false)).toBe("agent");
	});

	it("attributes agent-shell prompts to the agent even on a TTY", () => {
		expect(injectAttribution({ OMPCODE: "1" }, true)).toBe("agent");
		expect(injectAttribution({ CLAUDECODE: "1" }, true)).toBe("agent");
	});
});

describe("injectIntoRunningSession", () => {
	beforeEach(async () => {
		stdout = "";
		stderr = "";
		process.env.OMPCODE = "1";
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
			stdout += String(chunk);
			return true;
		}) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		}) as never);
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-inject-"));
		harness = await IsolatedDaemon.create();
	});

	afterEach(async () => {
		for (const lease of leases.splice(0)) {
			try {
				lease.release();
			} catch {
				// Daemon may already be gone.
			}
		}
		await stopPeers();
		vi.restoreAllMocks();
		if (harness) {
			await harness.dispose();
			harness = undefined;
		}
		if (tempRoot) {
			await fs.rm(tempRoot, { recursive: true, force: true });
			tempRoot = "";
		}
		if (originalOmpcode === undefined) delete process.env.OMPCODE;
		else process.env.OMPCODE = originalOmpcode;
	});

	it("returns undefined without asking for a body when no running session matches", async () => {
		const sessionDir = path.join(tempRoot, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		let bodyCalls = 0;
		const code = await injectIntoRunningSession({
			selector: "no-such-session",
			sessionDir,
			body: async () => {
				bodyCalls++;
				return "unused";
			},
		});
		expect(code).toBeUndefined();
		expect(bodyCalls).toBe(0);
		expect(stdout).toBe("");
		expect(stderr).toBe("");
	});

	it("delivers one mutual body to the stored session and every continuation copy", async () => {
		const sessionDir = path.join(tempRoot, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const rootId = `root-${crypto.randomUUID()}`;
		const copyId = `copy-${crypto.randomUUID()}`;
		await writeSessionFile(sessionDir, rootId);
		await writeSessionFile(sessionDir, copyId, { continuationOf: rootId });
		const rootPeer = await startPeer({ sessionId: rootId });
		const copyPeer = await startPeer({ sessionId: copyId, continuationOf: rootId });
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector: rootId,
			sessionDir,
			body: async () => {
				bodyCalls++;
				return "hello family";
			},
		});

		expect(code).toBe(0);
		expect(bodyCalls).toBe(1);
		expect(stderr).toBe("");
		expect(stdout.trimEnd().split("\n").sort()).toEqual(
			[
				`Injected into session ${copyId} (pid ${copyPeer.proc.pid}).`,
				`Injected into session ${rootId} (pid ${rootPeer.proc.pid}).`,
			].sort(),
		);
		for (const peer of [rootPeer, copyPeer]) {
			const delivered = await waitFor(
				() => peer.lines.find(line => line.delivered)?.delivered,
				"inject delivery",
				10_000,
			);
			expect(delivered).toEqual({
				body: "hello family",
				inject: "agent",
				to: MAIN_AGENT_ID,
				from: MAIN_AGENT_ID,
			});
		}
	});

	it("matches a unique live session by id prefix when nothing is stored", async () => {
		const sessionDir = path.join(tempRoot, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const prefix = `prefix-${crypto.randomUUID()}`;
		const sessionId = `${prefix}-only`;
		const peer = await startPeer({ sessionId });
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector: prefix,
			sessionDir,
			body: async () => {
				bodyCalls++;
				return "by prefix";
			},
		});

		expect(code).toBe(0);
		expect(bodyCalls).toBe(1);
		expect(stderr).toBe("");
		expect(stdout).toBe(`Injected into session ${sessionId} (pid ${peer.proc.pid}).\n`);
		const delivered = await waitFor(
			() => peer.lines.find(line => line.delivered)?.delivered,
			"inject delivery",
			10_000,
		);
		expect(delivered.body).toBe("by prefix");
	});

	it("fails without asking for a body when an unstored prefix names several live sessions", async () => {
		const sessionDir = path.join(tempRoot, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const prefix = `ambiguous-${crypto.randomUUID()}`;
		const idA = `${prefix}-a`;
		const idB = `${prefix}-b`;
		await Promise.all([startPeer({ sessionId: idA }), startPeer({ sessionId: idB })]);
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector: prefix,
			sessionDir,
			body: async () => {
				bodyCalls++;
				return "ambiguous";
			},
		});

		expect(code).toBe(1);
		expect(bodyCalls).toBe(0);
		expect(stdout).toBe("");
		expect(stderr.startsWith(`--inject: "${prefix}" matches several running sessions: `)).toBe(true);
		expect(stderr).toContain(idA);
		expect(stderr).toContain(idB);
		expect(stderr.endsWith("\n")).toBe(true);
	});

	it("reaches a running session with no stored turn without searching other project directories", async () => {
		const agentDir = path.join(tempRoot, "agent");
		const previousAgentDir = getAgentDir();
		setAgentDir(agentDir);
		try {
			const prefix = `fresh-${crypto.randomUUID()}`;
			const elsewhere = path.join(agentDir, "sessions", "-elsewhere");
			await fs.mkdir(elsewhere, { recursive: true });
			await writeSessionFile(elsewhere, `${prefix}-stored`);
			const liveId = `${prefix}-live`;
			// A session with no turn yet has a transcript path but no transcript.
			const sessionFile = path.join(agentDir, "sessions", "-live", `2026-01-01T00-00-00-000Z_${liveId}.jsonl`);
			const peer = await startPeer({ sessionId: liveId, sessionFile });

			const code = await injectIntoRunningSession({ selector: prefix, body: async () => "first prompt" });

			expect(code).toBe(0);
			expect(stdout).toBe(`Injected into session ${liveId} (pid ${peer.proc.pid}).\n`);
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("reports a prefix of two unrelated running sessions that have no stored turn as ambiguous", async () => {
		const prefix = `twin-${crypto.randomUUID()}`;
		for (const id of [`${prefix}-a`, `${prefix}-b`]) {
			await startPeer({
				sessionId: id,
				sessionFile: path.join(tempRoot, id, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
			});
		}

		const code = await injectIntoRunningSession({ selector: prefix, body: async () => "unused" });

		expect(code).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain("matches several running sessions");
	});

	it("opens the caller's stored session over a running one elsewhere that shares the prefix", async () => {
		const agentDir = path.join(tempRoot, "agent");
		const previousAgentDir = getAgentDir();
		setAgentDir(agentDir);
		try {
			const prefix = `local-${crypto.randomUUID()}`;
			const local = await computeDefaultSessionDirAsync(getProjectDir(), new FileSessionStorage());
			await fs.mkdir(local, { recursive: true });
			await writeSessionFile(local, `${prefix}-stored`);
			const liveId = `${prefix}-live`;
			const sessionFile = path.join(agentDir, "sessions", "-live", `2026-01-01T00-00-00-000Z_${liveId}.jsonl`);
			await startPeer({ sessionId: liveId, sessionFile });

			const code = await injectIntoRunningSession({ selector: prefix, body: async () => "unused" });

			expect(code).toBeUndefined();
			expect(stdout).toBe("");
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("reaches a running session and its running copy in another directory by their shared prefix", async () => {
		const prefix = `split-${crypto.randomUUID()}`;
		const [rootId, copyId] = [`${prefix}-a`, `${prefix}-b`];
		const fileIn = (dir: string, id: string) => path.join(tempRoot, dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
		// The copy joins first, so the answer cannot depend on roster order.
		await startPeer({ sessionId: copyId, continuationOf: rootId, sessionFile: fileIn("b", copyId) });
		await startPeer({ sessionId: rootId, sessionFile: fileIn("a", rootId) });

		const code = await injectIntoRunningSession({ selector: prefix, body: async () => "both" });

		expect(code).toBe(0);
		expect(stdout).toContain(rootId);
		expect(stdout).toContain(copyId);
	});
	it("reads no other transcript for a running session with no stored turn", async () => {
		const liveId = `idle-${crypto.randomUUID()}`;
		const dir = path.join(tempRoot, "idle");
		await fs.mkdir(dir, { recursive: true });
		const other = await writeSessionFile(dir, `other-${crypto.randomUUID()}`);
		const reads = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");
		await startPeer({ sessionId: liveId, sessionFile: path.join(dir, `2026-01-01T00-00-00-000Z_${liveId}.jsonl`) });

		const code = await injectIntoRunningSession({ selector: liveId, body: async () => "first prompt" });

		expect(code).toBe(0);
		expect(reads.mock.calls.map(call => call[0])).not.toContain(other);
	});
	it("keeps the filename session id for an unstored path and reaches a continuation copy", async () => {
		const rootId = `path-root-${crypto.randomUUID()}`;
		const copyId = `path-copy-${crypto.randomUUID()}`;
		const selector = path.join(tempRoot, "elsewhere", `2026-01-01T00-00-00-000Z_${rootId}.jsonl`);
		const peer = await startPeer({ sessionId: copyId, continuationOf: rootId });
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector,
			body: async () => {
				bodyCalls++;
				return "to the copy";
			},
		});

		expect(code).toBe(0);
		expect(bodyCalls).toBe(1);
		expect(stderr).toBe("");
		expect(stdout).toBe(`Injected into session ${copyId} (pid ${peer.proc.pid}).\n`);
		const delivered = await waitFor(
			() => peer.lines.find(line => line.delivered)?.delivered,
			"inject delivery",
			10_000,
		);
		expect(delivered.body).toBe("to the copy");
	});

	it("reports a held lease with no mesh peer and keeps the body unread", async () => {
		const id = `held-${crypto.randomUUID()}`;
		const selector = path.join(tempRoot, "elsewhere", `2026-01-01T00-00-00-000Z_${id}.jsonl`);
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		leases.push(lease!);
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector,
			body: async () => {
				bodyCalls++;
				return "unused";
			},
		});

		expect(code).toBe(1);
		expect(bodyCalls).toBe(0);
		expect(stdout).toBe("");
		expect(stderr).toBe(
			`--inject: session ${id} is running but not on the agent mesh; restart it or turn on task.crossInstance.\n`,
		);
	});

	it("writes per-peer success and failure lines and returns 1 when one delivery fails", async () => {
		const rootId = `mixed-root-${crypto.randomUUID()}`;
		const copyId = `mixed-copy-${crypto.randomUUID()}`;
		const selector = path.join(tempRoot, "elsewhere", `2026-01-01T00-00-00-000Z_${rootId}.jsonl`);
		const okPeer = await startPeer({ sessionId: rootId });
		const failPeer = await startPeer({ sessionId: copyId, continuationOf: rootId, mode: "fail" });
		let bodyCalls = 0;

		const code = await injectIntoRunningSession({
			selector,
			body: async () => {
				bodyCalls++;
				return "mixed";
			},
		});

		expect(code).toBe(1);
		expect(bodyCalls).toBe(1);
		expect(stdout).toBe(`Injected into session ${rootId} (pid ${okPeer.proc.pid}).\n`);
		expect(stderr).toBe(`--inject: pid ${failPeer.proc.pid}: peer refused\n`);
		for (const peer of [okPeer, failPeer]) {
			const delivered = await waitFor(
				() => peer.lines.find(line => line.delivered)?.delivered,
				"inject delivery",
				10_000,
			);
			expect(delivered.body).toBe("mixed");
		}
	});
});
