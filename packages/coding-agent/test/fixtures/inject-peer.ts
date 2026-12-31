/**
 * A minimal mesh peer on the wire: advertises one session, records inject
 * deliveries, and answers receipts. Tests arrange peers through startPeer.
 */
import { spawn as launchProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import * as path from "node:path";
import { waitFor } from "./daemon-harness";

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

/** One JSON line the peer script writes to stdout. */
export interface PeerLine {
	ready?: boolean;
	delivered?: { body: string; inject: string; to: string; from: string };
}

export interface StartedPeer {
	proc: SpawnedProcess;
	lines: PeerLine[];
	stderr: () => string;
}

const spawned: SpawnedProcess[] = [];

export function startPeer(
	config: { sessionId?: string; continuationOf?: string; mode?: "ok" | "fail" } = {},
): Promise<StartedPeer> {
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
	const lines: PeerLine[] = [];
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
			lines.push(JSON.parse.call(JSON, line) as PeerLine);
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

/** Stop every peer this fixture started, awaiting their exits. */
export async function stopPeers(): Promise<void> {
	for (const proc of spawned.splice(0)) {
		try {
			proc.kill();
		} catch {
			// Already exited.
		}
		await proc.exited.catch(() => {});
	}
}
