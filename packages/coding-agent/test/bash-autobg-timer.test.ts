import { TempDir } from "@oh-my-pi/pi-utils";
import { expect, it } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { BashTool } from "../src/tools/bash";
import { runBun } from "./helpers/Ucodingagen30";

const probe = path.join(import.meta.dir, "fixtures", "bash-autobg-exit-probe.ts");

it("publishes the children of a promoted command before reporting its exit", async () => {
  const dir = TempDir.createSync("omp-timed-job-");
  const manager = new AsyncJobManager({});
  try {
    const tool = new BashTool({
      cwd: dir.path(),
      getSessionFile: () => null,
      getSessionId: () => dir.path(),
      getSessionSpawns: () => "*",
      hasUI: false,
      settings: Settings.isolated(),
      asyncJobManager: manager,
    });
    const result = await tool.execute("promoted", {
      command: "until test -e release; do sleep 0.02; done; sleep 20 & echo started",
      timeout: 1.5,
    });
    const id = result.details?.async?.jobId;
    if (!id) throw new Error("expected timer promotion");
    const parent = manager.getJob(id);
    if (!parent) throw new Error("missing command job");
    await Bun.write(dir.join("release"), "");
    await parent.promise;
    const child = manager.getAllJobs().find(job => job.origin === "shellChild");
    if (!child) throw new Error("missing promoted child");
    expect(parent.status).toBe("completed");
    expect(parent.resultText).toContain(`proc://${child.id}`);
    expect(child.id).not.toBe(id);
    expect(child.holdsRun).toBe(false); // Even a finite shell child does not hold a headless final answer.
  } finally {
    manager.cancelAll();
    await manager.dispose();
    releaseShellSessions(dir.path());
    await dir.remove();
  }
});

/**
 * Runs one BashTool call in an isolated session with a live job manager.
 */
async function withBashTool<T>(
  call: (tool: BashTool, manager: AsyncJobManager, dir: TempDir) => Promise<T>,
): Promise<T> {
  const dir = TempDir.createSync("omp-long-timeout-");
  const manager = new AsyncJobManager({});
  try {
    const tool = new BashTool({
      cwd: dir.path(),
      getSessionFile: () => null,
      getSessionId: () => dir.path(),
      getSessionSpawns: () => "*",
      hasUI: false,
      settings: Settings.isolated(),
      asyncJobManager: manager,
    });
    return await call(tool, manager, dir);
  } finally {
    manager.cancelAll();
    await manager.dispose();
    releaseShellSessions(dir.path());
    await dir.remove();
  }
}

it("returns a proc:// job at once when the declared timeout outlasts the foreground window", async () => {
  for (const timeout of [120]) {
    await withBashTool(async (tool, manager) => {
      const started = performance.now();
      const result = await tool.execute(`long-${timeout}`, {
        command: "sleep 1.5; echo long-finished",
        timeout,
      });
      expect(performance.now() - started).toBeLessThan(1_000);
      const id = result.details?.async?.jobId;
      expect(id).toBeDefined();
      const job = manager.getJob(id!);
      if (!job) throw new Error("missing long-timeout job");
      await job.promise;
      expect(job.resultText).toContain("long-finished");
    });
  }
}, 30_000);

it("keeps a fast explicit short-timeout command inline", async () => {
  await withBashTool(async tool => {
    const result = await tool.execute("short", { command: "echo inline-ok", timeout: 30 });
    expect(result.details?.async).toBeUndefined();
    const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
    expect(text).toContain("inline-ok");
  });
}, 30_000);

it("does not keep the event loop alive after a fast bash command completes (#7235)", async () => {
  const start = performance.now();
  const { exitCode, stdout, stderr } = await runBun([probe], path.resolve(import.meta.dir, "../../.."));
  expect(exitCode, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
  // A leaked auto-background timer keeps the process alive for the entire foreground window.
  expect(performance.now() - start).toBeLessThan(15_000);
}, 32_000);
