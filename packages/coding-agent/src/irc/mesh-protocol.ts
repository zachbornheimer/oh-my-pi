/**
 * Wire contract of the agent mesh: constants, message unions, and the peer-address grammar.
 * Room and instance sides share these declarations; framing and delivery live in the transport.
 */
import type { AgentStatus } from "../registry/agent-hub-types";
import type { IrcDeliveryReceipt } from "./irc-types";

/** Daemon module kind and `caps` key. */
export const AGENT_MESH_KIND = "agents";
/** Bumped on incompatible changes to the messages below. */
export const AGENT_MESH_VERSION = 4;
/** Key of the one room unit, in the global scope. */
export const AGENT_MESH_ROOM_KEY = "room";

/** Status and transcript location published by a subagent's owning process. */
export interface MeshSubagent {
	id: string;
	status: AgentStatus;
	sessionFile: string;
}

/** Current registry state advertised by an instance. */
export interface MeshState {
	/** Canonical project directory (`canonicalProjectDir`) the instance runs in. */
	project: string;
	/** Root transcript; its artifact directory holds the published outputs. */
	sessionFile: string | null;
	/** Id of the root session (`--resume <id>`). Optional: older builds omit it. */
	sessionId?: string;
	/** Session this one was copied off because another process held it (`--inject` reaches such copies). */
	continuationOf?: string;
	/** Runtime cwd of the root session; differs from {@link project} after `/move`. Optional: older builds omit it. */
	cwd?: string;
	status: AgentStatus | "unknown";
	/** Epoch ms of the main agent's last activity at this publish. Optional: older builds omit it. */
	lastActivity?: number;
	agents: MeshSubagent[];
	/** Title of the root session; peers show it in place of the pid. */
	title?: string;
}

/** One instance in the room, as the roster shows it. */
export interface MeshPeer extends MeshState {
	pid: number;
}

/** Instance → room. */
export type MeshUp =
	| { t: "state"; state: MeshState }
	| {
			t: "send";
			id: string;
			toPid: number;
			to: string;
			from: string;
			body: string;
			progress?: boolean;
			/** `--inject`: run `body` as a prompt with this attribution instead of delivering a peer message. */
			inject?: "user" | "agent";
	  }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/** Room → instance. */
export type MeshDown =
	| { t: "roster"; peers: MeshPeer[] }
	| { t: "peer"; peer: MeshPeer }
	| {
			t: "deliver";
			id: string;
			fromPid: number;
			from: string;
			to: string;
			body: string;
			progress?: boolean;
			inject?: "user" | "agent";
	  }
	| { t: "receipt"; id: string; receipt: IrcDeliveryReceipt };

/** Split LF-delimited JSON from a tunnel's byte stream; malformed lines are skipped. */
export function lineReader(onMessage: (message: unknown) => void): (chunk: Uint8Array) => void {
	const decoder = new TextDecoder();
	let buffered = "";
	return chunk => {
		buffered += decoder.decode(chunk, { stream: true });
		for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
			const line = buffered.slice(0, newline).trim();
			buffered = buffered.slice(newline + 1);
			if (!line) continue;
			try {
				onMessage(JSON.parse(line));
			} catch {
				// Malformed line from a mismatched build: skip it.
			}
		}
	};
}

/** A remote mesh address: `<pid>` (its main agent) or `<pid>/<id>`. */
export interface PeerAddress {
	pid: number;
	/** Agent id inside that instance; undefined means its main agent. */
	id?: string;
}

const PEER_ADDRESS = /^(\d+)(?:\/([A-Za-z0-9_.-]+))?$/;

/** Parse `<pid>` / `<pid>/<id>`; undefined for a local id or an unsafe pid. */
export function parsePeerAddress(address: string): PeerAddress | undefined {
	const match = PEER_ADDRESS.exec(address);
	if (!match) return undefined;
	const pid = Number(match[1]);
	if (!Number.isSafeInteger(pid)) return undefined;
	return match[2] === undefined ? { pid } : { pid, id: match[2] };
}

/** Text form of a {@link PeerAddress}, as used for `IrcMessage.from`/`to`. */
export function formatPeerAddress(address: PeerAddress): string {
	return address.id === undefined ? String(address.pid) : `${address.pid}/${address.id}`;
}
