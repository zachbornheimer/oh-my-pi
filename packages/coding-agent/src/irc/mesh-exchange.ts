/**
 * One-shot agent-mesh exchange: attach to the mesh room, observe its roster,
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
const LATE_JOIN_GRACE_MS = 2_000;
const MESH_CLOSED = "agent mesh connection closed";
const RECEIPT_TIMEOUT = "delivery unconfirmed (timed out)";

export interface AgentMesh {
	roster(options: { extendWhen(peers: readonly MeshPeer[]): boolean }): Promise<readonly MeshPeer[]>;
	deliver(peers: readonly MeshPeer[], body: string, attribution: InjectAttribution): Promise<PeerReceipt[]>;
	close(): Promise<void>;
}

type ReceiptWaiter = (error: string | undefined) => void;

interface MeshWatch {
	peers(): readonly MeshPeer[];
	readonly roster: Promise<void>;
	readonly attached: boolean;
	waitForReceipt(id: string): Promise<string | undefined>;
	settleReceipt(id: string, error: string | undefined): void;
	onPeers(listener: () => void): () => void;
	onStop(listener: () => void): () => void;
	stop(): void;
}

export async function openAgentMesh(): Promise<AgentMesh> {
	const client = await daemonClient();
	const room = meshCapable(client)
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

function meshCapable(client: DaemonClient): boolean {
	return client.welcome.caps[AGENT_MESH_KIND] === AGENT_MESH_VERSION;
}

async function readRoster(
	watch: MeshWatch,
	extendWhen: (peers: readonly MeshPeer[]) => boolean,
): Promise<readonly MeshPeer[]> {
	await watch.roster;
	if (watch.attached) await awaitLateJoins(watch, extendWhen);
	return watch.peers();
}

async function awaitLateJoins(
	watch: MeshWatch,
	extendWhen: (peers: readonly MeshPeer[]) => boolean,
): Promise<void> {
	if (!extendWhen(watch.peers())) return;
	await new Promise<void>(resolve => {
		let done = false;
		const finish = (): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			unsubscribe();
			unsubscribeStop();
			resolve();
		};
		const timer = setTimeout(finish, LATE_JOIN_GRACE_MS);
		const unsubscribe = watch.onPeers(() => {
			if (!extendWhen(watch.peers())) finish();
		});
		const unsubscribeStop = watch.onStop(finish);
	});
}

async function deliverAll(
	tunnel: DaemonTunnel | undefined,
	watch: MeshWatch,
	peers: readonly MeshPeer[],
	body: string,
	attribution: InjectAttribution,
): Promise<PeerReceipt[]> {
	if (!tunnel) throw new Error("agent mesh is not attached");
	return Promise.all(peers.map(peer => confirmInject(tunnel, watch, peer, body, attribution)));
}

async function confirmInject(
	tunnel: DaemonTunnel,
	watch: MeshWatch,
	peer: MeshPeer,
	body: string,
	attribution: InjectAttribution,
): Promise<PeerReceipt> {
	const id = crypto.randomUUID();
	const pending = watch.waitForReceipt(id);
	const timer = setTimeout(() => watch.settleReceipt(id, RECEIPT_TIMEOUT), RECEIPT_WAIT_MS);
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
	try {
		const error = await pending;
		return error
			? { pid: peer.pid, sessionId: peer.sessionId, error }
			: { pid: peer.pid, sessionId: peer.sessionId };
	} finally {
		clearTimeout(timer);
	}
}

async function closeMesh(
	client: DaemonClient,
	lease: string | undefined,
	tunnel: DaemonTunnel | undefined,
	watch: MeshWatch,
): Promise<void> {
	watch.stop();
	tunnel?.close();
	if (lease) await client.release(lease);
}

function watchRoom(tunnel: DaemonTunnel | undefined): MeshWatch {
	const peers = new Map<number, MeshPeer>();
	const waiters = new Map<string, ReceiptWaiter>();
	const peerListeners = new Set<() => void>();
	const stopListeners = new Set<() => void>();
	const roster = Promise.withResolvers<void>();
	const notifyPeers = (): void => {
		for (const listener of peerListeners) listener();
	};
	const failWaiters = (error: string): void => {
		for (const settle of waiters.values()) settle(error);
		waiters.clear();
	};
	tunnel?.start(
		lineReader(message => {
			const down = parseMeshDown(message);
			if (!down) return;
			if (down.t === "roster") {
				peers.clear();
				for (const peer of down.peers) peers.set(peer.pid, peer);
				roster.resolve();
				notifyPeers();
			} else if (down.t === "peer") {
				peers.set(down.peer.pid, down.peer);
				notifyPeers();
			} else if (down.t === "receipt") {
				const error = down.receipt.outcome === "failed" ? (down.receipt.error ?? "delivery failed") : undefined;
				waiters.get(down.id)?.(error);
			}
		}),
		() => {
			roster.reject(new Error(MESH_CLOSED));
			failWaiters(MESH_CLOSED);
			for (const listener of stopListeners) listener();
		},
	);
	if (!tunnel) roster.resolve();
	const timer = setTimeout(() => roster.reject(new Error("agent mesh sent no roster")), ROSTER_WAIT_MS);
	void roster.promise.then(
		() => clearTimeout(timer),
		() => clearTimeout(timer),
	);
	return {
		peers: () => [...peers.values()],
		roster: roster.promise,
		attached: tunnel !== undefined,
		waitForReceipt(id) {
			const { promise, resolve: settleReceipt } = Promise.withResolvers<string | undefined>();
			waiters.set(id, error => {
				waiters.delete(id);
				settleReceipt(error);
			});
			return promise;
		},
		settleReceipt(id, error) {
			waiters.get(id)?.(error);
		},
		onPeers(listener) {
			peerListeners.add(listener);
			return () => peerListeners.delete(listener);
		},
		onStop(listener) {
			stopListeners.add(listener);
			return () => stopListeners.delete(listener);
		},
		stop() {
			clearTimeout(timer);
			roster.reject(new Error(MESH_CLOSED));
			failWaiters(MESH_CLOSED);
			for (const listener of stopListeners) listener();
			stopListeners.clear();
		},
	};
}

function parseMeshDown(message: unknown): MeshDown | undefined {
	if (!isRecord(message) || typeof message.t !== "string") return undefined;
	return message as unknown as MeshDown;
}
