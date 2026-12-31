import { describe, expect, it } from "bun:test";
import { readTranscriptPaged } from "@oh-my-pi/pi-coding-agent/session/sql-session-paged-read";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const lines = Array.from({ length: 40 * 256 }, (_, seq) => `${seq}\n`);
const expected = `${lines.join("")}tail`;

type Side = "leader" | "helper";

interface Faults {
	/** Helpers get no connection while the leader holds one, as Bun's pool queues them when new dials fail. */
	starveHelpers?: boolean;
	/** Fails the matching statement once, on the named side. */
	failOnce?: { on: Side; statement: string };
}

function transcriptRows(query: string, values: unknown[] | undefined): unknown[] {
	if (query === "file") return [{ content: "tail", last_seq: lines.length - 1 }];
	if (query === "page") {
		const [, from, to] = values as [string, number, number];
		return lines.slice(from, to).map(line => ({ line }));
	}
	return query.includes("pg_export_snapshot") ? [{ id: "00000003-0000001B-1" }] : [];
}

/** A bulk reader over in-memory rows whose first transaction is the leader. */
function fakeTranscriptClient(faults: Faults) {
	const leaderDone = Promise.withResolvers<void>();
	const lateImports: string[] = [];
	const helperRuns: Promise<unknown>[] = [];
	let transactions = 0;
	let failed = false;
	let leaderClosed = false;

	const transactionFor = (side: Side): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await Promise.resolve();
			const fault = faults.failOnce;
			if (!failed && fault?.on === side && query.startsWith(fault.statement)) {
				failed = true;
				throw new Error(`injected ${side} failure`);
			}
			if (query.startsWith("SET TRANSACTION SNAPSHOT") && leaderClosed) lateImports.push(query);
			return transcriptRows(query, values);
		},
	});

	const leaderTransaction = async (callback: (tx: SqlSessionStorageTransaction) => Promise<void>): Promise<void> => {
		try {
			await callback(transactionFor("leader"));
		} finally {
			leaderClosed = true;
			leaderDone.resolve();
		}
	};

	const client: SqlSessionStorageClient = {
		options: {},
		unsafe: async () => [],
		async transaction(callback) {
			if (transactions++ === 0) return leaderTransaction(callback);
			const started = faults.starveHelpers ? leaderDone.promise : Promise.resolve();
			const done = started.then(() => callback(transactionFor("helper")));
			helperRuns.push(done);
			return done;
		},
	};

	return { client, lateImports, helpersSettled: () => Promise.allSettled(helperRuns) };
}

function readWithFaults(faults: Faults) {
	const { client, lateImports, helpersSettled } = fakeTranscriptClient(faults);
	const body = readTranscriptPaged(
		{ client, openBulkReader: () => client, snapshots: true, queries: { file: "file", page: "page" } },
		"/s",
	);
	return { body, lateImports, helpersSettled };
}

describe("paged transcript read across helper connections", () => {
	it("finishes on the leader alone when no helper can get a connection, before the snapshot closes", async () => {
		const { body, lateImports, helpersSettled } = readWithFaults({ starveHelpers: true });

		expect(await body).toBe(expected);
		await helpersSettled();
		expect(lateImports).toEqual([]);
	}, 2000);

	it.each(["SET TRANSACTION SNAPSHOT", "page"])(
		"reads the whole transcript when one helper fails %s",
		async statement => {
			expect(await readWithFaults({ failOnce: { on: "helper", statement } }).body).toBe(expected);
		},
	);

	it("fails the read when the leader's own page query fails", async () => {
		await expect(readWithFaults({ failOnce: { on: "leader", statement: "page" } }).body).rejects.toThrow(
			"injected leader failure",
		);
	});
});
