/**
 * `--inject`: hand a `--resume` launch's prompt to every live omp instance
 * already running that session, over the agent mesh, instead of opening another.
 */
import * as path from "node:path";
import { getProjectDir, isRecord } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../daemon/client";
import { GLOBAL_SCOPE } from "../daemon/protocol";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionLeaseHeld } from "../session/lease-client";
import { resolveResumableSession } from "../session/session-listing";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	lineReader,
	type MeshDown,
	type MeshPeer,
	type MeshUp,
} from "./mesh-protocol";

const ROSTER_TIMEOUT_MS = 5_000;
const RECEIPT_TIMEOUT_MS = 40_000;

/** Session id a `--resume` value names: an id or id prefix as given, or a transcript path's id. */
function selectorId(selector: string): string {
	if (!selector.endsWith(".jsonl")) return selector.replace(/^omp:/, "");
	const name = path.basename(selector, ".jsonl");
	return name.slice(name.lastIndexOf("_") + 1);
}

/**
 * Deliver `body` to every live instance running the session `selector` names.
 *
 * Returns the process exit code, or undefined when no process runs the session,
 * so the caller opens it as a normal `--resume`.
 */
export async function injectIntoRunningSession(selector: string, body: string): Promise<number | undefined> {
	const id = selectorId(selector);
	const client = await daemonClient();
	if (client.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) {
		process.stderr.write("--inject: the running omp daemon has no compatible agent mesh.\n");
		return 1;
	}
	const opened = await client.open({
		kind: AGENT_MESH_KIND,
		scope: GLOBAL_SCOPE,
		key: AGENT_MESH_ROOM_KEY,
		label: "agent mesh",
	});
	const tunnel = await client.attach(opened.unit.id);
	const roster = Promise.withResolvers<MeshPeer[]>();
	const pending = new Map<string, (error: string | undefined) => void>();
	tunnel.start(
		lineReader(message => {
			if (!isRecord(message)) return;
			const down = message as unknown as MeshDown;
			if (down.t === "roster") roster.resolve(down.peers);
			else if (down.t === "receipt") {
				pending.get(down.id)?.(
					down.receipt.outcome === "failed" ? (down.receipt.error ?? "delivery failed") : undefined,
				);
			}
		}),
		() => {
			roster.reject(new Error("agent mesh connection closed"));
			for (const settle of pending.values()) settle("agent mesh connection closed");
		},
	);
	const rosterTimer = setTimeout(() => roster.reject(new Error("agent mesh sent no roster")), ROSTER_TIMEOUT_MS);
	try {
		const live = (await roster.promise).filter(peer => peer.pid !== process.pid);
		// A copy of a held session carries a new id and names the one it came from.
		const copiedFrom = new Map(live.map(peer => [peer.sessionId, peer.continuationOf]));
		const sessions = new Set<string>();
		const peers = live.filter(peer => {
			const lineage = new Set<string>();
			for (let at = peer.sessionId; at && !lineage.has(at);) {
				lineage.add(at);
				at = at === peer.sessionId ? peer.continuationOf : copiedFrom.get(at);
			}
			// Oldest match, so an id prefix shared by a session and its copy names one session.
			const match = [...lineage].findLast(sessionId => sessionId.startsWith(id));
			if (match) sessions.add(match);
			return match !== undefined;
		});
		if (sessions.size > 1) {
			process.stderr.write(`--inject: "${id}" matches several running sessions: ${[...sessions].join(", ")}\n`);
			return 1;
		}
		if (peers.length === 0) {
			// Running but absent from the mesh (older build, cross-instance off): opening a second copy is wrong.
			// Leases are keyed by the full id, and `id` may be a prefix of it.
			const stored = await resolveResumableSession(id, getProjectDir());
			if (isSessionLeaseHeld(stored?.session.id ?? id)) {
				process.stderr.write(
					`--inject: session ${id} is running but not on the agent mesh; restart it or turn on task.crossInstance.\n`,
				);
				return 1;
			}
			return undefined;
		}
		// A shell an agent spawned must not speak as the user.
		const attribution = process.env.OMPCODE ? "agent" : "user";
		const results = await Promise.all(
			peers.map(async peer => {
				const sendId = crypto.randomUUID();
				const { promise, resolve } = Promise.withResolvers<string | undefined>();
				const timer = setTimeout(() => resolve("delivery unconfirmed (timed out)"), RECEIPT_TIMEOUT_MS);
				pending.set(sendId, resolve);
				const send: MeshUp = {
					t: "send",
					id: sendId,
					toPid: peer.pid,
					to: MAIN_AGENT_ID,
					from: MAIN_AGENT_ID,
					body,
					inject: attribution,
				};
				tunnel.send(`${JSON.stringify(send)}\n`);
				const error = await promise;
				clearTimeout(timer);
				pending.delete(sendId);
				return { pid: peer.pid, error };
			}),
		);
		for (const { pid, error } of results) {
			if (error) process.stderr.write(`--inject: pid ${pid}: ${error}\n`);
			else process.stdout.write(`Injected into session ${[...sessions][0]} (pid ${pid}).\n`);
		}
		return results.some(result => result.error) ? 1 : 0;
	} finally {
		clearTimeout(rosterTimer);
		tunnel.close();
		if (opened.lease) await client.release(opened.lease);
	}
}
