import { expect, test } from "bun:test";
import { settleStopPass, type StopPassHost } from "./session/stop-obligation-pass";
import type { StopObligationState } from "./session/stop-obligations";

const stub = "/ext/native-memory.ts#stop:0";

function host(emit: StopPassHost["emit"]) {
	let state: StopObligationState = {
		records: [{ issuer: stub, id: "extension-load", progress: "p", stops: 1, actionAttempted: false, status: "paused", detail: "Required extension unavailable" }],
		cancelled: [],
		settled: [],
	};
	const value: StopPassHost = {
		readState: () => state,
		writeState: next => void (state = next),
		emit,
		runAction: async () => ({ kind: "ran" }) as never,
		notice: () => {},
	};
	return { value, records: () => state.records };
}

test("a load failure saved by an earlier run is released once the extension loads", async () => {
	const h = host(async () => undefined);
	expect((await settleStopPass(h.value)).kind).toBe("settled");
	expect(h.records()).toEqual([]);
});

test("the stop stays blocked while the extension still fails to load", async () => {
	const h = host(async () => ({ decision: "block", issuer: stub, reason: "Required extension unavailable", obligation: { id: "extension-load", unavailable: true } }) as never);
	expect((await settleStopPass(h.value)).kind).not.toBe("settled");
	expect(h.records().map(r => r.id)).toEqual(["extension-load"]);
});
