import { expect, test } from "bun:test";
import { watch } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellOwner } from "../../src/exec/shell-owner";

test("a job-free native owner checkpoints and exits independently of its connected host", async () => {
 const root = mkdtempSync(join(tmpdir(), "native-owner-idle-")); const socketPath = join(root, "owner.sock");
 const owner = new ShellOwner(socketPath); const shell = owner.create({ sessionEnv: { IDLE_OPTION: "persisted" } });
 try {
  await shell.run({ command: "idle_value=restored" });
  const status = await owner.request("status") as { pid: number };
  const controller = new AbortController();
  const events = watch(root, { signal: controller.signal });
  try { for await (const _event of events) if (existsSync(socketPath + ".state") && !existsSync(socketPath + ".lock")) break; }
  finally { controller.abort(); }
  expect(existsSync(socketPath)).toBe(false);
  let output = "";
  await shell.run({ command: "printf '%s:%s' \"$IDLE_OPTION\" \"$idle_value\"" }, (_error, chunk) => { output += chunk; });
  const resumed = await owner.request("status") as { pid: number };
  expect(resumed.pid).not.toBe(status.pid); expect(output).toBe("persisted:restored");
 } finally { await owner.request("close"); rmSync(root, { recursive: true, force: true }); }
}, 15_000);
