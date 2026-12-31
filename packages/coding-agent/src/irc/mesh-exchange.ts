/**
 * One-shot agent-mesh exchange: attach to the mesh room, wait for its roster,
 * deliver prompts, and correlate receipts with a deadline.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../daemon/client";
import { GLOBAL_SCOPE, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { InjectAttribution, PeerReceipt } from "./inject.owner";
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

export interface AgentMesh {
	roster(options: { extendWhen(peers: readonly MeshPeer[]): boolean }): Promise<readonly MeshPeer[]>;
	deliver(peers: readonly MeshPeer[], body: string, attribution: InjectAttribution): Promise<PeerReceipt[]>;
	close(): Promise<void>;
}

type Waiters = Map<string, (error: string | undefined) => void>;

interface RoomWatch {
	peers: () => MeshPeer[];
	readonly roster: Promise<void>;
	readonly waiters: Waiters;
	readonly attached: boolean;
	stop(): void;
}

export async function openAgentMesh(): Promise<AgentMesh> {
	const client = await daemonClient();
	// An incompatible mesh reaches nobody; the lease check in the caller still sees what runs.
	const room =
		client.welcome.caps[AGENT_MESH_KIND] === AGENT_MESH_VERSION
			? await client.open({
					kind: AGENT_MESH_KIND,
					scope: GLOBAL_SCOPE,
					key: AGENT_MESH_ROOM_KEY,
					label: "agent mesh",
				})
			: undefined;
	const tunnel = room ? await client.attach(room.unit.id) : undefined;
	const watch = watchRoom(tunnel);
	return {
		roster: options => readRoster(watch, options.extendWhen),
		deliver: (peers, body, attribution) => deliverAll(tunnel, watch, peers, body, attribution),
		close: () => closeMesh(client, room?.lease, tunnel, watch),
	};
}

async function readRoster(
	watch: RoomWatch,
	extendWhen: (peers: readonly MeshPeer[]) => boolean,
): Promise<readonly MeshPeer[]> {
	await watch.roster;
	if (watch.attached && extendWhen(watch.peers())) await Bun.sleep(LATE_PEER_MS);
	return watch.peers();
}

async function deliverAll(
	tunnel: DaemonTunnel | undefined,
	watch: RoomWatch,
	peers: readonly MeshPeer[],
	body: string,
	attribution: InjectAttribution,
): Promise<PeerReceipt[]> {
	if (!tunnel) throw new Error("agent mesh is not attached");
	return Promise.all(peers.map(peer => confirmInject(tunnel, watch.waiters, peer, body, attribution)));
}

async function closeMesh(
	client: DaemonClient,
	lease: string | undefined,
	tunnel: DaemonTunnel | undefined,
	watch: RoomWatch,
): Promise<void> {
	watch.stop();
	tunnel?.close();
	if (lease) await client.release(lease);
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
				waiters.get(down.id)?.(
					down.receipt.outcome === "failed" ? (down.receipt.error ?? "delivery failed") : undefined,
				);
			}
		}),
		() => {
			roster.reject(new Error("agent mesh connection closed"));
			for (const settle of waiters.values()) settle("agent mesh connection closed");
		},
	);
	if (!tunnel) roster.resolve();
	const timer = setTimeout(() => roster.reject(new Error("agent mesh sent no roster")), ROSTER_WAIT_MS);
	void roster.promise.then(
		() => clearTimeout(timer),
		() => clearTimeout(timer),
	);
	return { peers: () => [...peers.values()], roster: roster.promise, waiters, attached: tunnel !== undefined, stop: () => clearTimeout(timer) };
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
