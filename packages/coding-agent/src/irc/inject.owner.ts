/**
 * One-shot agent-mesh inject: state the fact for one resume selector and hand
 * delivery to the mesh exchange.
 */
import { probeSessionLeases } from "../session/lease-client";
import { sessionFamily } from "../session/session-family";
import type { MeshPeer } from "./mesh-protocol";
import { openAgentMesh } from "./mesh-exchange";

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

export type InjectPlan =
	| { kind: "resume" }
	| { kind: "ambiguous"; selector: string; sessionIds: readonly (string | undefined)[] }
	| { kind: "deliver"; missing: readonly string[]; targets: readonly MeshPeer[] };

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

/** Held session ids no selected mesh peer speaks for. */
export function heldWithoutPeer(
	peers: readonly MeshPeer[],
	family: ReadonlySet<string>,
	selector: string,
	selfPid: number,
	held: readonly string[],
): string[] {
	const reached = new Set(peersForInject(peers, family, selector, selfPid).map(peer => peer.sessionId));
	return held.filter(id => !reached.has(id));
}

export function planSessionInject(
	family: ReadonlySet<string>,
	selector: string,
	peers: readonly MeshPeer[],
	held: readonly string[],
	selfPid: number,
): InjectPlan {
	const targets = peersForInject(peers, family, selector, selfPid);
	const missing = heldWithoutPeer(peers, family, selector, selfPid, held);
	const sessions = new Set(targets.map(peer => peer.sessionId));
	if (!family.size && sessions.size > 1) {
		return { kind: "ambiguous", selector, sessionIds: [...sessions] };
	}
	if (targets.length === 0) {
		return missing.length ? { kind: "deliver", missing, targets } : { kind: "resume" };
	}
	return { kind: "deliver", missing, targets };
}

export async function deliverSessionInject(request: SessionInjectRequest): Promise<SessionInjectFact> {
	const family = await sessionFamily(request.selector, request.sessionDir);
	const mesh = await openAgentMesh();
	try {
		const peers = await mesh.roster({
			extendWhen: current =>
				heldWithoutPeer(current, family, request.selector, process.pid, probeSessionLeases([...family]).held)
					.length > 0,
		});
		const plan = planSessionInject(
			family,
			request.selector,
			peers,
			probeSessionLeases([...family]).held,
			process.pid,
		);
		if (plan.kind === "ambiguous") {
			return { kind: "ambiguous", selector: plan.selector, sessionIds: plan.sessionIds };
		}
		if (plan.kind === "resume") return { kind: "resume" };
		if (plan.missing.length) request.onHeldOffMesh?.(plan.missing);
		// Never open another copy while one runs, reachable or not.
		if (plan.targets.length === 0) return { kind: "reported", missing: plan.missing, receipts: [] };
		const body = await request.body();
		const receipts = await mesh.deliver(plan.targets, body, request.attribution);
		return { kind: "reported", missing: plan.missing, receipts };
	} finally {
		await mesh.close();
	}
}
