/**
 * One-shot agent-mesh inject exchange: resolve a session family, attach to the
 * mesh room, deliver one prompt to each live peer running the session or a copy,
 * and report what the world said as a fact.
 */
import * as path from "node:path";
import { getProjectDir, isRecord } from "@oh-my-pi/pi-utils";
import { isSessionPathArg } from "../cli/flag-tables";
import { daemonClient } from "../daemon/client";
import { GLOBAL_SCOPE, type DaemonTunnel } from "../daemon/protocol";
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

const ROSTER_WAIT_MS = 5_000;
const RECEIPT_WAIT_MS = 40_000;
/** How long a session that holds its lease gets to (re)join the mesh, as after a daemon restart. */
const LATE_PEER_MS = 2_000;

export type InjectAttribution = "user" | "agent";

export interface SessionInjectRequest {
	selector: string;
	sessionDir?: string;
	body: () => Promise<string>;
	attribution: InjectAttribution;
	onHeldOffMesh?: (ids: readonly string[]) => void;
}

export interface PeerReceipt {
	pid: number;
	sessionId: string | undefined;
	error?: string;
}

export type SessionInjectFact =
	| { kind: "resume" }
	| { kind: "ambiguous"; selector: string; sessionIds: readonly (string | undefined)[] }
	| { kind: "reported"; missing: readonly string[]; receipts: readonly PeerReceipt[] };

type Waiters = Map<string, (error: string | undefined) => void>;

interface RoomWatch {
	peers: Map<number, MeshPeer>;
	waiters: Waiters;
	roster: Promise<void>;
	stop: () => void;
}

/**
 * Ids of the stored session `--resume selector` opens and of every copy linked to
 * it by `continuationOf`, running or not; empty when nothing is stored for it.
 */
export async function sessionFamily(selector: string, sessionDir: string | undefined): Promise<Set<string>> {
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
	for (let grew = true; grew; ) {
		grew = false;
		for (const session of stored) {
			if (family.has(session.id) || !session.continuationOf || !family.has(session.continuationOf)) continue;
			family.add(session.id);
			grew = true;
		}
	}
	return family;
}

/** Live mesh peers that speak for the stored session, a copy, or (nothing stored) a session id prefix. */
export function peersForInject(
	peers: Iterable<MeshPeer>,
	family: ReadonlySet<string>,
	selector: string,
	selfPid: number,
): MeshPeer[] {
	return [...peers].filter(
		peer =>
			peer.pid !== selfPid &&
			(family.size
				? family.has(peer.sessionId ?? "") || family.has(peer.continuationOf ?? "")
				: peer.sessionId?.startsWith(selector)),
	);
}

export async function deliverSessionInject(request: SessionInjectRequest): Promise<SessionInjectFact> {
	const family = await sessionFamily(request.selector, request.sessionDir);
	const client = await daemonClient();
	// An incompatible mesh reaches nobody; the lease check below still sees what runs.
	const room =
		client.welcome.caps[AGENT_MESH_KIND] === AGENT_MESH_VERSION
			? await client.open({
					kind: AGENT_MESH_KIND,
					scope: GLOBAL_SCOPE,
					key: AGENT_MESH_ROOM_KEY,
					label: "agent mesh",
				})
			: undefined;
	let tunnel: DaemonTunnel | undefined;
	let watch: RoomWatch | undefined;
	try {
		tunnel = room ? await client.attach(room.unit.id) : undefined;
		watch = watchRoom(tunnel);
		await watch.roster;
		const targets = () => peersForInject(watch!.peers.values(), family, request.selector, process.pid);
		/** Copies some process holds that no mesh peer speaks for. */
		const missing = () => {
			const reached = new Set(targets().map(peer => peer.sessionId));
			return probeSessionLeases([...family]).held.filter(id => !reached.has(id));
		};
		if (missing().length) await Bun.sleep(LATE_PEER_MS);
		const found = targets();
		const absent = missing();
		const sessions = new Set(found.map(peer => peer.sessionId));
		if (!family.size && sessions.size > 1) {
			return { kind: "ambiguous", selector: request.selector, sessionIds: [...sessions] };
		}
		if (absent.length) request.onHeldOffMesh?.(absent);
		// Never open another copy while one runs, reachable or not.
		if (found.length === 0) {
			return absent.length ? { kind: "reported", missing: absent, receipts: [] } : { kind: "resume" };
		}
		const body = await request.body();
		const receipts = await Promise.all(
			found.map(peer => confirmInject(tunnel!, watch!.waiters, peer, body, request.attribution)),
		);
		return { kind: "reported", missing: absent, receipts };
	} finally {
		watch?.stop();
		tunnel?.close();
		if (room?.lease) await client.release(room.lease);
	}
}

function watchRoom(tunnel: DaemonTunnel | undefined): RoomWatch {
	const peers = new Map<number, MeshPeer>();
	const waiters: Waiters = new Map();
	const roster = Promise.withResolvers<void>();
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
				waiters.get(down.id)?.(down.receipt.outcome === "failed" ? (down.receipt.error ?? "delivery failed") : undefined);
			}
		}),
		() => {
			roster.reject(new Error("agent mesh connection closed"));
			for (const settle of waiters.values()) settle("agent mesh connection closed");
		},
	);
	if (!tunnel) roster.resolve();
	const timer = setTimeout(() => roster.reject(new Error("agent mesh sent no roster")), ROSTER_WAIT_MS);
	return { peers, waiters, roster: roster.promise, stop: () => clearTimeout(timer) };
}

async function confirmInject(
	tunnel: DaemonTunnel,
	waiters: Waiters,
	peer: MeshPeer,
	body: string,
	attribution: InjectAttribution,
): Promise<PeerReceipt> {
	const id = crypto.randomUUID();
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	const timer = setTimeout(() => resolve("delivery unconfirmed (timed out)"), RECEIPT_WAIT_MS);
	waiters.set(id, resolve);
	const send: MeshUp = {
		t: "send",
		id,
		toPid: peer.pid,
		to: MAIN_AGENT_ID,
		from: MAIN_AGENT_ID,
		body,
		inject: attribution,
	};
	tunnel.send(`${JSON.stringify(send)}\n`);
	const error = await promise;
	clearTimeout(timer);
	waiters.delete(id);
	return error ? { pid: peer.pid, sessionId: peer.sessionId, error } : { pid: peer.pid, sessionId: peer.sessionId };
}
