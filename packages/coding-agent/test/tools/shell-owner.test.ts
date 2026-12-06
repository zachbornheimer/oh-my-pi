import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { PipeStreams } from "@oh-my-pi/pi-natives";
import { ShellOwner, getParkableShellOwnerJob, parkShellOwnerJob, type ShellOwnerStreamSnapshot } from "../../src/exec/shell-owner";
import { decodeShellOwner, encodeShellOwner, type ShellOwnerRecord } from "../../src/exec/shell-owner-protocol";

async function fixture(run: (owner: ShellOwner, root: string) => Promise<void>): Promise<void> {
 const root = mkdtempSync(join(tmpdir(), "shell-owner-"));
 const owner = new ShellOwner(join(root, "owner.sock"));
 try { await run(owner, root); }
 finally { await owner.request("close"); rmSync(root, { recursive: true, force: true }); }
}
test("an independent native shell retains variables and adopts its completed fork", async () => {
 await fixture(async owner => {
  const shell = owner.create({});
  await shell.run({ command: "carried=original" });
  const fork = shell.fork(); await fork.run({ command: "carried=from_fork" });
  expect(await shell.adopt(fork)).toBe(true);
  let output = "";
  const result = await shell.run({ command: "printf '%s' \"$carried\"" }, (_error, chunk) => { output += chunk; });
  expect(result.exitCode).toBe(0); expect(output).toBe("from_fork");
 });
}, 15_000);

test("pipeline bytes and final trace cross the production owner boundary", async () => {
 await fixture(async owner => {
  const shell = owner.create({}); let snapshots: ShellOwnerStreamSnapshot[] = []; let trace: unknown;
  const result = await shell.run({ command: "printf 'pipeline-bytes' | cat", streams: new PipeStreams() }, undefined, value => { trace = value; }, value => { snapshots = value; });
  expect(result.exitCode).toBe(0); expect(trace).toBeDefined();
  expect(snapshots.some(stream => stream.chunk?.data.toString() === "pipeline-bytes")).toBe(true);
  expect(snapshots.every(stream => !stream.info.open)).toBe(true);
 });
}, 15_000);

test("speech callbacks preserve requests rather than running a system synthesizer", async () => {
 await fixture(async owner => {
  const spoken: string[] = [];
  const result = await owner.create({}).run({ command: "say 'native speech relay'", speech: { handler: async (_error, request) => { if (request.text) spoken.push(request.text); return { configured: true }; } } });
  expect(result.exitCode).toBe(0); expect(spoken).toEqual(["native speech relay"]);
 });
}, 15_000);

test("binary filesystem payloads and bigint offsets survive the wire", () => {
 const source = { offset: 9007199254740995n, data: Buffer.from([0, 255, 128]), samples: new Float32Array([0.25, -0.5]) };
 const decoded = decodeShellOwner<typeof source>(encodeShellOwner(source));
 expect(decoded.offset).toBe(source.offset); expect(decoded.data.equals(source.data)).toBe(true); expect([...decoded.samples]).toEqual([...source.samples]);
});

test("checkpoint and restart restore each shell's own environment and native state", async () => {
 await fixture(async owner => {
  const first = owner.create({ sessionEnv: { OWNER_OPTION: "first" } });
  const second = owner.create({ sessionEnv: { OWNER_OPTION: "second" } });
  await first.run({ command: "value=one; alias greet='printf hello'" });
  await second.run({ command: "value=two" });
  await owner.request("checkpoint");
  let one = ""; let two = "";
  await first.run({ command: "printf '%s:%s' \"$OWNER_OPTION\" \"$value\"" }, (_error, value) => { one += value; });
  await second.run({ command: "printf '%s:%s' \"$OWNER_OPTION\" \"$value\"" }, (_error, value) => { two += value; });
  expect(one).toBe("first:one"); expect(two).toBe("second:two");
 });
}, 15_000);

test("active host callbacks reject park and command-boundary checkpoint", async () => {
 await fixture(async owner => {
  const shell = owner.create({}); const called = Promise.withResolvers<void>(); const answer = Promise.withResolvers<{configured: boolean}>();
  const sessionId = randomUUID();
  shell.bindJob({ sessionId, toolCallId: "call", jobId: "job", command: "say blocking" });
  const running = shell.run({ command: "say blocking", speech: { handler: async () => { called.resolve(); return answer.promise; } } });
  await called.promise;
  expect(await parkShellOwnerJob(sessionId, "call")).toBe(false);
  await expect(owner.request("checkpoint")).rejects.toThrow("live work or callbacks");
  answer.resolve({ configured: true }); expect((await running).exitCode).toBe(0);
 });
}, 15_000);

test("parked native work resumes by stable identity once without reexecuting", async () => {
 await fixture(async (owner, root) => {
  const shell = owner.create({}); const started = Promise.withResolvers<void>();
  const command = `printf start; sleep 0.15; printf x >> '${root}/effect'; printf end`;
  const sessionId = randomUUID();
  shell.bindJob({ sessionId, toolCallId: "call", jobId: "job", command });
  void shell.run({ command }, (_error, value) => { if (value.includes("start")) started.resolve(); });
  await started.promise;
  const record = getParkableShellOwnerJob(sessionId)!;
  expect(record).toBeDefined(); expect(await parkShellOwnerJob(sessionId, "call")).toBe(true);
  let output = "";
  const result = await owner.resume(record).run({ command }, (_error, value) => { output += value; });
  expect(result.exitCode).toBe(0); expect(readFileSync(join(root, "effect"), "utf8")).toBe("x"); expect(output).toBe("startend");
  await owner.request("checkpoint");
  let replay = "";
  const terminal = await owner.resume(record).run({ command }, (_error, value) => { replay += value; });
  expect(terminal.exitCode).toBe(0); expect(replay).toBe("startend"); expect(readFileSync(join(root, "effect"), "utf8")).toBe("x");
 });
}, 15_000);

test("native deadline is enforced by the independent owner and the shell remains usable", async () => {
 await fixture(async owner => {
  const shell = owner.create({});
  const result = await shell.run({ command: "sleep 10", timeoutMs: 30 });
  expect(result.timedOut).toBe(true);
  let output = "";
  expect((await shell.run({ command: "printf recovered" }, (_error, chunk) => { output += chunk; })).exitCode).toBe(0);
  expect(output).toBe("recovered");
 });
}, 15_000);
