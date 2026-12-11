import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendHardKillExit,
	causeFromWaitStatus,
	HARD_KILL_EXIT_CUSTOM_TYPE,
	hardKillExitRecord,
	readSessionTail,
	transcriptEndsWithExit,
} from "../src/session/hard-kill-record";

function sessionFile(content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hard-kill-record-"));
	const file = path.join(dir, "session.jsonl");
	fs.writeFileSync(file, content);
	return file;
}

const HEADER = JSON.stringify({ type: "session", version: 3, id: "01a173dd-dead-7000-0000-000000000001", timestamp: "2026-12-11T00:00:00.000Z", cwd: "/tmp" });
const START = JSON.stringify({ type: "custom", customType: "tool_execution_start", id: "abcd1234", parentId: null, timestamp: "2026-12-11T00:00:01.000Z", data: { toolCallId: "call-1", toolName: "bash", startedAt: "2026-12-11T00:00:01.000Z" } });

describe("hardKillExitRecord", () => {
	it("chains a sigkill exit onto the transcript's leaf", () => {
		const tail = readSessionTail(`${HEADER}\n${START}\n`);
		if (!tail) throw new Error("expected a session tail");
		const now = new Date("2026-12-11T00:00:02.000Z");
		const record = hardKillExitRecord(tail, { now, pid: 4242, cause: causeFromWaitStatus(9) });
		expect(record).toMatchObject({
			type: "custom",
			customType: HARD_KILL_EXIT_CUSTOM_TYPE,
			parentId: "abcd1234",
			timestamp: now.toISOString(),
			data: { reason: "sigkill", kind: "signal", signal: 9, recordedAt: now.toISOString(), pid: 4242 },
		});
		expect(record.id).not.toBe("abcd1234");
		expect(tail.taken.has(record.id)).toBe(false);
	});

	it("recognises a transcript that already ends in an exit record", () => {
		const exit = JSON.stringify({ type: "custom", customType: "session_exit", id: "eeee9999", parentId: "abcd1234", data: { reason: "sigterm", kind: "signal" } });
		expect(transcriptEndsWithExit(`${HEADER}\n${START}\n${exit}\n`)).toBe(true);
		expect(transcriptEndsWithExit(`${HEADER}\n${START}\n`)).toBe(false);
	});
	it("reads the signal number from a waitpid status, not from the dead process", () => {
		expect(causeFromWaitStatus(9)).toEqual({ kind: "signal", signal: 9 });
		expect(causeFromWaitStatus(15)).toEqual({ kind: "signal", signal: 15 });
		expect(causeFromWaitStatus(0)).toEqual({ kind: "exit", code: 0 });
		expect(causeFromWaitStatus(1 << 8)).toEqual({ kind: "exit", code: 1 });
		expect(causeFromWaitStatus(0x7f)).toEqual({ kind: "unknown" });
	});
});

describe("appendHardKillExit", () => {
	it("records sigkill on a transcript whose owner is gone", () => {
		const file = sessionFile(`${HEADER}\n${START}\n`);
		const now = new Date("2026-12-11T00:00:03.000Z");
		const result = appendHardKillExit(file, { now, pid: 7, ownerAlive: false });
		expect(result.appended).toBe(true);
		expect(result.record?.data).toMatchObject({ reason: "unknown, process gone, no reaper", kind: "process_exit", pid: 7 });

		const lines = fs.readFileSync(file, "utf8").trim().split("\n");
		const written = JSON.parse(lines[lines.length - 1]) as { customType: string; parentId: string; data: { reason: string } };
		expect(written.customType).toBe("session_exit");
		expect(written.parentId).toBe("abcd1234");
		expect(written.data.reason).toBe("unknown, process gone, no reaper");
	});

	it("writes nothing unless the caller says the owner is gone", () => {
		const file = sessionFile(`${HEADER}\n${START}\n`);
		expect(appendHardKillExit(file)).toEqual({ appended: false, skip: "lease-unknown" });
		expect(appendHardKillExit(file, { ownerAlive: null })).toEqual({ appended: false, skip: "lease-unknown" });
		expect(appendHardKillExit(file, { ownerAlive: true })).toEqual({ appended: false, skip: "owner-alive" });
		expect(fs.readFileSync(file, "utf8")).toBe(`${HEADER}\n${START}\n`);

		const freed = appendHardKillExit(file, { ownerAlive: false, now: new Date("2026-12-11T00:00:04.000Z") });
		expect(freed.appended).toBe(true);
	});

	it("writes one record when two watchers see the same death", () => {
		const file = sessionFile(`${HEADER}\n${START}\n`);
		expect(appendHardKillExit(file, { ownerAlive: false }).appended).toBe(true);
		expect(appendHardKillExit(file, { ownerAlive: false })).toEqual({ appended: false, skip: "already-recorded" });
		const exits = fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter(line => line.includes('"session_exit"'));
		expect(exits).toHaveLength(1);
	});

	it("writes nothing for a file that holds no session", () => {
		const file = sessionFile('{"type":"message"}\n');
		expect(appendHardKillExit(file, { ownerAlive: false })).toEqual({ appended: false, skip: "no-session" });
	});
	it("keeps the record on its own line when the kill cut a line short", () => {
		const file = sessionFile(`${HEADER}\n${START.slice(0, 20)}`);
		const result = appendHardKillExit(file, { ownerAlive: false });
		expect(result.appended).toBe(true);
		const lines = fs.readFileSync(file, "utf8").split("\n").filter(line => line.length > 0);
		const written = JSON.parse(lines[lines.length - 1]) as { data: { reason: string } };
		expect(written.data).toMatchObject({ reason: "unknown, process gone, no reaper", kind: "process_exit" });
	});

	it("chains onto the branch an off-branch last line names", () => {
		const offBranch = JSON.stringify({
			type: "custom",
			customType: "model_usage",
			id: "late9999",
			parentId: "abcd1234",
			activeLeafId: "abcd1234",
			timestamp: "2026-12-11T00:00:02.000Z",
		});
		const tail = readSessionTail(`${HEADER}\n${START}\n${offBranch}\n`);
		expect(tail?.leafId).toBe("abcd1234");
	});
});
