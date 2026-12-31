/**
 * `--inject`: hand a `--resume` launch's prompt to every live omp instance
 * already running that session or a copy of it, over the agent mesh, instead of
 * opening another.
 */
import * as path from "node:path";
import { getProjectDir, isRecord } from "@oh-my-pi/pi-utils";
import { isSessionPathArg } from "../cli/flag-tables";
import { daemonClient } from "../daemon/client";
import { GLOBAL_SCOPE } from "../daemon/protocol";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { probeSessionLeases } from "../session/lease-client";
import { sessionIdFromSessionPath } from "../session/session-header-id";
import { resolveResumableSession } from "../session/session-listing";
import { SessionManager } from "../session/session-manager";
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
/** How long a session that holds its lease gets to (re)join the mesh, as after a daemon restart. */
const LATE_PEER_MS = 2_000;

export interface InjectRequest {
	/** The `--resume` value: a session id, id prefix, or transcript path. */
	selector: string;
	sessionDir?: string;
	/** The prompt, asked for only once something is there to receive it. */
	body: () => Promise<string>;
}

/** Who an injected prompt speaks as: the user only when a person typed the command, never an agent's shell. */
export function injectAttribution(env: NodeJS.ProcessEnv, stdinIsTTY: boolean): "user" | "agent" {
	return stdinIsTTY && !env.OMPCODE && !env.CLAUDECODE ? "user" : "agent";
}

/**
 * Ids of the stored session `--resume selector` opens and of every copy linked to
 * it by `continuationOf`, running or not; empty when nothing is stored for it.
 */
async function sessionFamily(selector: string, sessionDir: string | undefined): Promise<Set<string>> {
	const cwd = getProjectDir();
	// Run for a path too: it opens the session store that SessionManager.list reads.
	const match = await resolveResumableSession(selector, cwd, sessionDir);
	const target = isSessionPathArg(selector) ? path.resolve(cwd, selector) : match?.session.path;
	if (!target) return new Set();
	const stored = await SessionManager.list(cwd, path.dirname(target));
	const picked = stored.find(session => session.path === target);
	if (!picked) {
		// A path from another machine, or one only the session store holds: its file name still names the session.
		const id = sessionIdFromSessionPath(target);
		return new Set(id ? [id] : []);
	}
	const byId = new Map(stored.map(session => [session.id, session]));
	const family = new Set([picked.id]);
	for (let at = picked.continuationOf; at && !family.has(at); at = byId.get(at)?.continuationOf) family.add(at);
	for (let grew = true; grew;) {
		grew = false;
		for (const session of stored) {
			if (family.has(session.id) || !session.continuationOf || !family.has(session.continuationOf)) continue;
			family.add(session.id);
			grew = true;
		}
	}
	return family;
}

/**
 * Deliver the prompt to every live instance running the named session or a copy.
 *
 * Returns the process exit code, or undefined when no process runs it, so the
 * caller opens it as a normal `--resume`.
 */
export async function injectIntoRunningSession(request: InjectRequest): Promise<number | undefined> {
	const { selector } = request;
	const family = await sessionFamily(selector, request.sessionDir);
	const peers = new Map<number, MeshPeer>();
	const pending = new Map<string, (error: string | undefined) => void>();
	const roster = Promise.withResolvers<void>();
	const client = await daemonClient();
	// An incompatible mesh reaches nobody; the lease check below still sees what runs.
	const opened =
		client.welcome.caps[AGENT_MESH_KIND] === AGENT_MESH_VERSION
			? await client.open({
					kind: AGENT_MESH_KIND,
					scope: GLOBAL_SCOPE,
					key: AGENT_MESH_ROOM_KEY,
					label: "agent mesh",
				})
			: undefined;
	const tunnel = opened && (await client.attach(opened.unit.id));
	tunnel?.start(
		lineReader(message => {
			if (!isRecord(message)) return;
			const down = message as unknown as MeshDown;
			if (down.t === "roster") {
				for (const peer of down.peers) peers.set(peer.pid, peer);
				roster.resolve();
			} else if (down.t === "peer") {
				peers.set(down.peer.pid, down.peer);
			} else if (down.t === "receipt") {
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
	if (!tunnel) roster.resolve();
	const rosterTimer = setTimeout(() => roster.reject(new Error("agent mesh sent no roster")), ROSTER_TIMEOUT_MS);
	try {
		await roster.promise;
		// A session with nothing written yet is only on the mesh, so match it by id prefix there.
		const targets = () =>
			[...peers.values()].filter(
				peer =>
					peer.pid !== process.pid &&
					(family.size
						? family.has(peer.sessionId ?? "") || family.has(peer.continuationOf ?? "")
						: peer.sessionId?.startsWith(selector)),
			);
		/** Copies some process holds that no mesh peer speaks for. */
		const unreachable = () => {
			const reached = new Set(targets().map(peer => peer.sessionId));
			return probeSessionLeases([...family]).held.filter(id => !reached.has(id));
		};
		if (unreachable().length) await Bun.sleep(LATE_PEER_MS);
		const found = targets();
		const missing = unreachable();
		const sessions = new Set(found.map(peer => peer.sessionId));
		if (!family.size && sessions.size > 1) {
			process.stderr.write(
				`--inject: "${selector}" matches several running sessions: ${[...sessions].join(", ")}\n`,
			);
			return 1;
		}
		for (const id of missing) {
			process.stderr.write(
				`--inject: session ${id} is running but not on the agent mesh; restart it or turn on task.crossInstance.\n`,
			);
		}
		// Never open another copy while one runs, reachable or not.
		if (found.length === 0) return missing.length ? 1 : undefined;
		const body = await request.body();
		const attribution = injectAttribution(process.env, process.stdin.isTTY === true);
		const results = await Promise.all(
			found.map(async peer => {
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
				tunnel!.send(`${JSON.stringify(send)}\n`);
				const error = await promise;
				clearTimeout(timer);
				pending.delete(sendId);
				return { peer, error };
			}),
		);
		for (const { peer, error } of results) {
			if (error) process.stderr.write(`--inject: pid ${peer.pid}: ${error}\n`);
			else process.stdout.write(`Injected into session ${peer.sessionId} (pid ${peer.pid}).\n`);
		}
		return missing.length || results.some(result => result.error) ? 1 : 0;
	} finally {
		clearTimeout(rosterTimer);
		tunnel?.close();
		if (opened?.lease) await client.release(opened.lease);
	}
}
