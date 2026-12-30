import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { IsolatedDaemon, waitFor } from "../../test/fixtures/daemon-harness";
import { daemonClient } from "../daemon/client";
import { GLOBAL_SCOPE } from "../daemon/protocol";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import type { IrcDeliveryReceipt } from "./irc-types";
import { AgentMesh, WakeBudget } from "./mesh-link";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	lineReader,
	type MeshDown,
	type MeshPeer,
	type MeshUp,
} from "./mesh-protocol";

setDefaultTimeout(120_000);

const WAKE_WINDOW_MS = 10 * 60_000;
const FIXTURE = path.join(import.meta.dir, "..", "..", "test", "fixtures", "mesh-session.ts");

/** A minimal session stub: enough for an offline AgentMesh to construct and dispose. */
function stubSession(): never {
	const unsubscribe = () => {};
	return {
		sessionManager: {
			onSessionNameChanged: () => unsubscribe,
			onLocationChanged: () => unsubscribe,
			onPersistenceNotice: () => unsubscribe,
			getSessionFile: () => null,
			getSessionId: () => "stub-session",
			getHeader: () => undefined,
			getCwd: () => process.cwd(),
			getSessionName: () => undefined,
		},
		registerSessionChangeCallback: () => unsubscribe,
	} as never;
}

function offlineMesh(): AgentMesh {
	const mesh = new AgentMesh(process.cwd(), stubSession());
	mesh.stop();
	return mesh;
}

describe("WakeBudget", () => {
	it("resets the shared agent-inject budget when the user attends, even with no peer recorded", () => {
		const budget = new WakeBudget();
		for (let i = 0; i < 20; i++) expect(budget.spend(0, 1_000)).toBe(true);
		expect(budget.spend(0, 1_001)).toBe(false);

		budget.attended(2_000);
		expect(budget.spend(0, 2_001)).toBe(true);
	});

	it("frees a peer's budget exactly when its oldest wakes leave the window", () => {
		const budget = new WakeBudget();
		for (let i = 0; i < 20; i++) expect(budget.spend(7, 1_000)).toBe(true);

		expect(budget.spend(7, 1_000 + WAKE_WINDOW_MS - 1)).toBe(false);
		expect(budget.spend(7, 1_000 + WAKE_WINDOW_MS)).toBe(true);
	});
});

describe("AgentMesh offline behavior", () => {
	it("fails a send with a clear receipt while not connected", async () => {
		const mesh = offlineMesh();
		await expect(mesh.send({ pid: 4321 }, MAIN_AGENT_ID, "hi")).resolves.toEqual({
			to: "4321",
			outcome: "failed",
			error: "Not connected to the agent mesh.",
		});
		await expect(mesh.send({ pid: 4321, id: "worker" }, MAIN_AGENT_ID, "hi")).resolves.toMatchObject({
			to: "4321/worker",
			outcome: "failed",
		});
	});

	it("reports no peers, no labels and excludes itself", () => {
		const mesh = offlineMesh();
		expect(mesh.peers()).toEqual([]);
		expect(mesh.peers({ allProjects: true })).toEqual([]);
		expect(mesh.peer(4321)).toBeUndefined();
		expect(mesh.peer(process.pid)).toBeUndefined();
		expect(mesh.label({ pid: 4321 })).toBeUndefined();
		expect(mesh.label({ pid: 4321, id: "worker" })).toBeUndefined();
		mesh.noteUserInput();
		mesh.stop();
	});
});

interface FixtureLine {
	sessionId?: string;
	file?: string;
	user?: string;
	attribution?: string;
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const gone = once(child, "exit");
	child.kill();
	await gone;
}

describe("AgentMesh inject delivery", () => {
	it("wakes a live session through an inject deliver, preserving the attribution and receipt", async () => {
		const harness = await IsolatedDaemon.create();
		let child: ChildProcess | undefined;
		let closeTunnel: (() => void) | undefined;
		const client = await daemonClient();
		let lease: string | undefined;
		try {
			child = fork(FIXTURE, [harness.dir], {
				env: { ...process.env, PI_CODING_AGENT_DIR: harness.dir, PI_NO_TITLE: "1", OMPCODE: undefined },
				stdio: ["ignore", "pipe", "inherit", "ipc"],
			});
			const lines: FixtureLine[] = [];
			const read = lineReader(message => lines.push(message as FixtureLine));
			void (async () => {
				for await (const chunk of child!.stdout!) read(chunk);
			})();
			const ready = await waitFor(() => lines.find(line => line.sessionId), "session fixture", 60_000);
			expect(ready.file).toBeTruthy();

			const opened = await client.open({
				kind: AGENT_MESH_KIND,
				scope: GLOBAL_SCOPE,
				key: AGENT_MESH_ROOM_KEY,
				label: "mesh-link test sender",
			});
			lease = opened.lease;
			const tunnel = await client.attach(opened.unit.id);
			closeTunnel = () => tunnel.close();

			const peers = new Map<number, MeshPeer>();
			const receipts = new Map<string, IrcDeliveryReceipt>();
			tunnel.start(
				lineReader(message => {
					const down = message as MeshDown;
					if (down.t === "roster") for (const peer of down.peers) peers.set(peer.pid, peer);
					if (down.t === "peer") peers.set(down.peer.pid, down.peer);
					if (down.t === "receipt") receipts.set(down.id, down.receipt);
				}),
				() => {},
			);
			const target = await waitFor(
				() => [...peers.values()].find(peer => peer.pid !== process.pid && peer.sessionId === ready.sessionId),
				"fixture in the mesh room",
				60_000,
			);

			async function sendInject(body: string, inject: "user" | "agent") {
				const id = crypto.randomUUID();
				const message: MeshUp = {
					t: "send",
					id,
					toPid: target.pid,
					to: MAIN_AGENT_ID,
					from: MAIN_AGENT_ID,
					body,
					inject,
				};
				tunnel.send(`${JSON.stringify(message)}\n`);
				const receipt = await waitFor(() => receipts.get(id), `receipt for ${body}`, 60_000);
				const delivered = await waitFor(() => lines.find(line => line.user === body), `prompt ${body}`, 60_000);
				return { receipt, delivered };
			}

			const asAgent = await sendInject("from another instance", "agent");
			expect(asAgent.receipt).toMatchObject({ to: MAIN_AGENT_ID, outcome: "woken" });
			expect(asAgent.delivered.attribution).toBe("agent");

			const asUser = await sendInject("typed by a person", "user");
			expect(asUser.receipt.to).toBe(MAIN_AGENT_ID);
			expect(["woken", "injected"]).toContain(asUser.receipt.outcome);
			expect(asUser.delivered.attribution).toBe("user");
		} finally {
			closeTunnel?.();
			if (lease) await client.release(lease).catch(() => {});
			if (child) await stopChild(child);
			await harness.dispose();
		}
	});
});
