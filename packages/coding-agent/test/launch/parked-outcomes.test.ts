import { afterEach, describe, expect, it, vi } from "bun:test";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient, DaemonOp, DaemonResult, UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { settledParkedOutcomes } from "@oh-my-pi/pi-coding-agent/launch/parked-outcomes";

function daemon(name: string, fields: Partial<UnitSnapshot> = {}): UnitSnapshot {
	const now = Date.now();
	return {
		id: `${name}-id`,
		kind: "proc",
		scope: { kind: "project", dir: "/tmp/parked" },
		key: name,
		label: name,
		generation: `${name}-gen`,
		state: "exited",
		pids: [],
		createdAt: now,
		startedAt: now,
		restartCount: 0,
		outputBytes: 0,
		leases: 0,
		policy: { hold: "detached", idleMs: 0, onIdle: "stop", restart: "no", survive: "detached" },
		supervised: false,
		...fields,
	};
}

/** A broker listing `units` whose logs are `logs[name]`; records every operation it is sent. */
function fakeBroker(units: UnitSnapshot[], logs: Record<string, string>) {
	const operations: DaemonOp[] = [];
	const client = {
		welcome: {},
		request: async (operation: DaemonOp): Promise<DaemonResult<DaemonOp["op"]>> => {
			operations.push(operation);
			if (operation.op === "list") return { units } as DaemonResult<"list">;
			if (operation.op === "logs") {
				const requestedKey = typeof operation.unit === "string" ? operation.unit : operation.unit.key;
				const unit = units.find(candidate => candidate.key === requestedKey) ?? daemon("missing");
				return {
					op: "logs",
					text: logs[unit.key] ?? "",
					terminalOutput: "",
					cursor: 0,
					unit,
				} as DaemonResult<"logs">;
			}
			throw new Error(`unexpected ${operation.op}`);
		},
		close: () => {},
	} as unknown as DaemonClient;
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	return operations;
}

const call = (jobId: string) => ({ toolCallId: `call_${jobId}`, toolName: "bash", jobId });

describe("settledParkedOutcomes", () => {
	afterEach(() => vi.restoreAllMocks());

	it("returns the output of a finished job and keeps a still-running or unknown one parked", async () => {
		const operations = fakeBroker(
			[daemon("done", { state: "exited", exitCode: 0 }), daemon("busy", { state: "running" })],
			{ done: "build ok\n", busy: "still going\n" },
		);
		const settled = await settledParkedOutcomes("/tmp/parked", [call("done"), call("busy"), call("gone")]);
		expect([...settled.keys()]).toEqual(["done"]);
		expect(settled.get("done")).toEqual({ text: "build ok\n\n[exit code 0]", isError: false });
		// Only the finished job's logs are read.
		expect(operations.filter(operation => operation.op === "logs")).toHaveLength(1);
	});

	it("marks a non-zero exit and a broker-reported failure as errors", async () => {
		fakeBroker(
			[
				daemon("bad", { state: "exited", exitCode: 3 }),
				daemon("crashed", { state: "failed", exitReason: "spawn failed" }),
			],
			{ bad: "boom", crashed: "" },
		);
		const settled = await settledParkedOutcomes("/tmp/parked", [call("bad"), call("crashed")]);
		expect(settled.get("bad")).toEqual({ text: "boom\n[exit code 3]", isError: true });
		expect(settled.get("crashed")).toEqual({ text: "\n[spawn failed]", isError: true });
	});

	it("keeps only the tail of an oversized log and never drops the exit line", async () => {
		fakeBroker([daemon("big", { state: "exited", exitCode: 0 })], { big: `${"a".repeat(70_000)}END` });
		const settled = await settledParkedOutcomes("/tmp/parked", [call("big")]);
		const text = settled.get("big")?.text ?? "";
		expect(text.endsWith("END\n[exit code 0]")).toBe(true);
		// 64 KiB of log tail plus the short exit line, not the whole 70 KB.
		expect(text.length).toBe(64 * 1024 + "\n[exit code 0]".length);
	});

	it("does not contact the broker when nothing is parked", async () => {
		const spy = vi.spyOn(daemonClient, "daemonClient");
		expect((await settledParkedOutcomes("/tmp/parked", [])).size).toBe(0);
		expect(spy).not.toHaveBeenCalled();
	});
});
