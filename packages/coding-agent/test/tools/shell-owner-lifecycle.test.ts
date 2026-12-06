import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellOwner } from "../../src/exec/shell-owner";
import type { ShellOwnerRecord } from "../../src/exec/shell-owner-protocol";

test("native command survives its host process and wakes the same session with one durable result", async () => {
 const root = mkdtempSync(join(tmpdir(), "native-owner-lifecycle-"));
 const brokerPath = join(root, "broker.sock");
 const notified = Promise.withResolvers<string>();
 const broker = createServer(socket => {
  socket.once("data", bytes => { const request = bytes.toString(); socket.end("OK owner-lifecycle-test queued\n"); notified.resolve(request); });
 });
 const listening = Promise.withResolvers<void>(); broker.listen(brokerPath, listening.resolve); await listening.promise;
 const socketPath = join(root, "owner.sock"); const sessionId = "owner-lifecycle-test";
 const command = `printf started; sleep 0.2; printf one >> '${root}/effect'; printf 'finished'`;
 let owner: ShellOwner | undefined;
 try {
  const host = Bun.spawn([process.execPath, join(import.meta.dir, "shell-owner-host.fixture.ts"), socketPath, sessionId, command], {
   env: { ...process.env, OMP_JOBOWNER: "", OMP_BROKER_SOCK: brokerPath, OMP_JOBS_ROOT: join(root, "jobs") }, stdout: "pipe", stderr: "pipe",
  });
  const output = await new Response(host.stdout).text(); const stderr = await new Response(host.stderr).text();
  expect(await host.exited).toBe(0); expect(stderr).not.toContain("error:");
  const record = JSON.parse(output.trim()) as ShellOwnerRecord;
  const wake = await notified.promise;
  expect(wake).toStartWith(`EVENT ${sessionId} `);
  expect(readFileSync(join(root, "effect"), "utf8")).toBe("one");
  owner = new ShellOwner(socketPath); let resultText = "";
  const result = await owner.resume(record).run({ command }, (_error, chunk) => { resultText += chunk; });
  expect(result.exitCode).toBe(0); expect(resultText).toBe("startedfinished");
  expect(readFileSync(join(root, "effect"), "utf8")).toBe("one");
 } finally {
  await owner?.request("close"); broker.close(); rmSync(root, { recursive: true, force: true });
 }
}, 15_000);

test("a callback queued after host exit wakes and uses the resubscribed host capability", async () => {
 const root = mkdtempSync(join(tmpdir(), "native-owner-callback-"));
 const brokerPath = join(root, "broker.sock"); const notified = Promise.withResolvers<string>();
 const broker = createServer(socket => socket.once("data", bytes => { socket.end("OK callback-test queued\n"); notified.resolve(bytes.toString()); }));
 const listening = Promise.withResolvers<void>(); broker.listen(brokerPath, listening.resolve); await listening.promise;
 const socketPath = join(root, "owner.sock"); const command = "printf started; sleep 0.2; say 'resumed capability'";
 let owner: ShellOwner | undefined;
 try {
  const host = Bun.spawn([process.execPath, join(import.meta.dir, "shell-owner-host.fixture.ts"), socketPath, "callback-test", command, "speech"], {
   env: { ...process.env, OMP_JOBOWNER: "", OMP_BROKER_SOCK: brokerPath, OMP_JOBS_ROOT: join(root, "jobs") }, stdout: "pipe", stderr: "pipe",
  });
  const output = await new Response(host.stdout).text(); expect(await host.exited).toBe(0);
  const record = JSON.parse(output.trim()) as ShellOwnerRecord;
  expect(await notified.promise).toContain("Native shell needs its host capabilities");
  owner = new ShellOwner(socketPath); const spoken: string[] = [];
  const result = await owner.resume(record).run({ command, speech: { handler: async (_error, request) => { if (request.text) spoken.push(request.text); return { configured: true }; } } });
  expect(result.exitCode).toBe(0); expect(spoken).toEqual(["resumed capability"]);
 } finally { await owner?.request("close"); broker.close(); rmSync(root, { recursive: true, force: true }); }
}, 15_000);
