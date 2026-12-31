import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn as launchProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { IsolatedDaemon, waitFor } from "../../test/fixtures/daemon-harness";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { tryAcquireSessionLease } from "../session/lease-client";
import { injectAttribution, injectIntoRunningSession } from "./inject";

setDefaultTimeout(120_000);

const PACKAGE_DIR = path.resolve(import.meta.dir, "..", "..");

/** A minimal mesh peer on the wire: advertises one session and answers inject deliveries. */
const PEER_SCRIPT = `
import { daemonClient } from "./src/daemon/client.ts";
import { AGENT_MESH_KIND, AGENT_MESH_ROOM_KEY, lineReader } from "./src/irc/mesh-protocol.ts";
import { GLOBAL_SCOPE } from "./src/daemon/protocol.ts";
import { MAIN_AGENT_ID } from "./src/registry/agent-registry.ts";

const mode = process.env.PEER_MODE ?? "ok";
const sessionId = process.env.PEER_SESSION_ID;
const continuationOf = process.env.PEER_CONTINUATION_OF || undefined;
const client = await daemonClient();
const opened = await client.open({
	kind: AGENT_MESH_KIND,
	scope: GLOBAL_SCOPE,
	key: AGENT_MESH_ROOM_KEY,
	label: "inject test peer",
});
const tunnel = await client.attach(opened.unit.id);
const probeId = crypto.randomUUID();
const { promise: ready, resolve: markReady } = Promise.withResolvers();
tunnel.start(
	lineReader(message => {
		if (!message || typeof message !== "object") return;
		if (message.t === "deliver") {
			if (message.inject !== undefined) {
				process.stdout.write(
					JSON.stringify({
						delivered: {
							body: message.body,
							inject: message.inject,
							to: message.to,
							from: message.from,
						},
					}) + "\\n",
				);
			}
			const receipt =
				mode === "fail"
					? { to: message.to, outcome: "failed", error: "peer refused" }
					: { to: message.to, outcome: "injected" };
			tunnel.send(JSON.stringify({ t: "receipt", id: message.id, receipt }) + "\\n");
		} else if (message.t === "receipt" && message.id === probeId) {
			markReady();
		}
	}),
	() => {},
);
const state = {
	project: process.cwd(),
	sessionFile: null,
	...(sessionId ? { sessionId } : {}),
	...(continuationOf ? { continuationOf } : {}),
	status: "idle",
	agents: [],
};
tunnel.send(JSON.stringify({ t: "state", state }) + "\\n");
tunnel.send(
	JSON.stringify({
		t: "send",
		id: probeId,
		toPid: process.pid,
		to: MAIN_AGENT_ID,
		from: MAIN_AGENT_ID,
		body: "probe",
	}) + "\\n",
);
await ready;
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n");
setInterval(() => {}, 1_000);
`;

interface SpawnedProcess {
	pid: number;
	kill(): void;
	exited: Promise<number>;
}

interface StartedPeer {
	proc: SpawnedProcess;
	lines: Array<Record<string, any>>;
	stderr: () => string;
}

function startPeer(config: { sessionId?: string; continuationOf?: string; mode?: "ok" | "fail" } = {}): Promise<StartedPeer> {
	const env: Record<string, string> = { ...(process.env as Record<string, string>), PEER_MODE: config.mode ?? "ok" };
	if (config.sessionId) env.PEER_SESSION_ID = config.sessionId;
	else delete env.PEER_SESSION_ID;
	if (config.continuationOf) env.PEER_CONTINUATION_OF = config.continuationOf;
	else delete env.PEER_CONTINUATION_OF;
	const child = launchProcess(process.execPath, ["-e", PEER_SCRIPT], {
		cwd: PACKAGE_DIR,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const { promise: exited, resolve: markExited } = Promise.withResolvers<number>();
	child.once("exit", code => markExited(code ?? 1));
	const proc: SpawnedProcess = { pid: child.pid ?? 0, kill: () => void child.kill(), exited };
	spawned.push(proc);
	const lines: Array<Record<string, any>> = [];
	let stderr = "";
	const readLines = (stream: Readable | null, onLine: (line: string) => void) => {
		if (!stream) return;
		const reader = createInterface({ input: stream });
		reader.on("line", text => {
			const line = text.trim();
			if (line) onLine(line);
		});
	};
	readLines(child.stdout, line => {
		try {
			lines.push(JSON.parse.call(JSON, line));
		} catch {
			// Ignore non-JSON diagnostics.
		}
	});
	readLines(child.stderr, line => {
		stderr += `${line}\n`;
	});
	return waitFor(() => lines.find(line => line.ready === true), "test peer ready", 30_000).then(() => ({
		proc,
		lines,
		stderr: () => stderr,
	}));
}

async function writeSessionFile(
	dir: string,
	id: string,
	options: { continuationOf?: string } = {},
): Promise<string> {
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

const spawned: SpawnedProcess[] = [];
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
		for (const proc of spawned.splice(0)) {
			try {
				proc.kill();
			} catch {
				// Already exited.
			}
			await proc.exited.catch(() => {});
		}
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
		const delivered = await waitFor(() => peer.lines.find(line => line.delivered)?.delivered, "inject delivery", 10_000);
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
		const delivered = await waitFor(() => peer.lines.find(line => line.delivered)?.delivered, "inject delivery", 10_000);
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
			const delivered = await waitFor(() => peer.lines.find(line => line.delivered)?.delivered, "inject delivery", 10_000);
			expect(delivered.body).toBe("mixed");
		}
	});
});
