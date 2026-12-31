/**
 * Inject-test mesh peer: advertise one session, record inject deliveries,
 * answer receipts, then stay alive until the test fixture kills it.
 */
import { daemonClient } from "../../src/daemon/client";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { AGENT_MESH_KIND, AGENT_MESH_ROOM_KEY, lineReader } from "../../src/irc/mesh-protocol";
import { MAIN_AGENT_ID } from "../../src/registry/agent-registry";
import { isRecord } from "@oh-my-pi/pi-utils";

interface MeshLine {
	t?: string;
	id?: string;
	inject?: string;
	body?: string;
	to?: string;
	from?: string;
}

interface SessionAdvertisement {
	project: string;
	sessionFile: string | null;
	sessionId?: string;
	continuationOf?: string;
	status: "idle";
	agents: [];
}

const mode = process.env.PEER_MODE ?? "ok";
const sessionId = process.env.PEER_SESSION_ID;
const continuationOf = process.env.PEER_CONTINUATION_OF || undefined;
const probeId = crypto.randomUUID();
const { promise: tunnelReady, resolve: markReady } = Promise.withResolvers<void>();

const client = await daemonClient();
const opened = await client.open({
	kind: AGENT_MESH_KIND,
	scope: GLOBAL_SCOPE,
	key: AGENT_MESH_ROOM_KEY,
	label: "inject test peer",
});
const tunnel = await client.attach(opened.unit.id);

tunnel.start(
	lineReader(message => {
		onTunnelLine(message);
	}),
	() => {},
);

await runPeer();

async function runPeer(): Promise<void> {
	tunnel.send(JSON.stringify({ t: "state", state: advertisedState() }) + "\n");
	tunnel.send(
		JSON.stringify({
			t: "send",
			id: probeId,
			toPid: process.pid,
			to: MAIN_AGENT_ID,
			from: MAIN_AGENT_ID,
			body: "probe",
		}) + "\n",
	);
	await tunnelReady;
	process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\n");
	await holdOpen();
}

function onTunnelLine(message: unknown): void {
	if (!isRecord(message)) return;
	const line = message as MeshLine;
	if (line.t === "deliver") {
		recordInject(line);
		sendReceipt(line);
		return;
	}
	noteProbe(line);
}

function recordInject(message: MeshLine): void {
	if (message.inject === undefined) return;
	process.stdout.write(
		JSON.stringify({
			delivered: {
				body: message.body,
				inject: message.inject,
				to: message.to,
				from: message.from,
			},
		}) + "\n",
	);
}

function sendReceipt(message: MeshLine): void {
	const receipt =
		mode === "fail"
			? { to: message.to, outcome: "failed", error: "peer refused" }
			: { to: message.to, outcome: "injected" };
	tunnel.send(JSON.stringify({ t: "receipt", id: message.id, receipt }) + "\n");
}

function noteProbe(message: MeshLine): void {
	if (message.t === "receipt" && message.id === probeId) markReady();
}

function advertisedState(): SessionAdvertisement {
	return {
		project: process.cwd(),
		sessionFile: process.env.PEER_SESSION_FILE ?? null,
		...(sessionId ? { sessionId } : {}),
		...(continuationOf ? { continuationOf } : {}),
		status: "idle",
		agents: [],
	};
}

function holdOpen(): Promise<void> {
	return new Promise(() => {});
}
