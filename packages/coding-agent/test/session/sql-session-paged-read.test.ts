import { describe, expect, it } from "bun:test";
import { readTranscriptPaged } from "@oh-my-pi/pi-coding-agent/session/sql-session-paged-read";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const PAGE_COUNT = 40;
const PAGE_SIZE = 256;
const SNAPSHOT_ID = "00000003-0000001B-1";
const lines = Array.from({ length: PAGE_COUNT * PAGE_SIZE }, (_, seq) => `${seq}\n`);
const expected = `${lines.join("")}tail`;

type Side = "leader" | "helper";

interface Fault {
	on: Side;
	statement: string;
}

interface Faults {
	starveHelpers?: boolean;
	failOnce?: Fault;
}

function rowsFor(query: string, values: unknown[] | undefined): unknown[] {
	if (query === "file") return [{ content: "tail", last_seq: lines.length - 1 }];
	if (query === "page") {
		const [, from, to] = values as [string, number, number];
		return lines.slice(from, to).map(line => ({ line }));
	}
	return query.includes("pg_export_snapshot") ? [{ id: SNAPSHOT_ID }] : [];
}

function fakeClient({ starveHelpers = false, failOnce }: Faults) {
	const leaderDone = Promise.withResolvers<void>();
	const lateImports: string[] = [];
	const helperRuns: Promise<unknown>[] = [];
	let transactions = 0;
	let faultSpent = false;
	let leaderReleased = false;

	const transactionFor = (side: Side): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			await Promise.resolve();
			if (!faultSpent && failOnce?.on === side && query.startsWith(failOnce.statement)) {
				faultSpent = true;
				throw new Error(`injected ${side} failure`);
			}
			if (leaderReleased && query.startsWith("SET TRANSACTION SNAPSHOT")) lateImports.push(query);
			return rowsFor(query, values);
		},
	});

	const runLeader = async (callback: (tx: SqlSessionStorageTransaction) => Promise<void>) => {
		try {
			await callback(transactionFor("leader"));
		} finally {
			leaderReleased = true;
			leaderDone.resolve();
		}
	};

	const client: SqlSessionStorageClient = {
		options: {},
		unsafe: async () => [],
		async transaction(callback) {
			if (transactions++ === 0) return runLeader(callback);
			const start = starveHelpers ? leaderDone.promise : Promise.resolve();
			const run = start.then(() => callback(transactionFor("helper")));
			helperRuns.push(run);
			return run;
		},
	};

	return { client, lateImports, helpersSettled: () => Promise.allSettled(helperRuns) };
}

function read(faults: Faults) {
	const fake = fakeClient(faults);
	const body = readTranscriptPaged(
		{
			client: fake.client,
			openBulkReader: () => fake.client,
			snapshots: true,
			queries: { file: "file", page: "page" },
		},
		"/s",
	);
	return { body, ...fake };
}

describe("paged transcript read across helper connections", () => {
	it("finishes on the leader alone when no helper can get a connection", async () => {
		const { body, lateImports, helpersSettled } = read({ starveHelpers: true });
		expect(await body).toBe(expected);
		await helpersSettled();
		expect(lateImports).toEqual([]);
	}, 2000);

	it.each(["SET TRANSACTION SNAPSHOT", "page"])(
		"reads the whole transcript when one helper fails %s",
		async statement => {
			expect(await read({ failOnce: { on: "helper", statement } }).body).toBe(expected);
		},
	);

	it("fails the read when the leader's own page query fails", async () => {
		await expect(read({ failOnce: { on: "leader", statement: "page" } }).body).rejects.toThrow(
			"injected leader failure",
		);
	});
});
