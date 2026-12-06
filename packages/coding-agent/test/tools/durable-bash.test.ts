/**
 * The durable-job adapter owns three properties the pre-existing branch got wrong:
 *
 * 1. Completion reconciliation is triggered by ANY directory event and re-reads
 *    authoritative state. The old observer filtered `fs.watch` on the filenames
 *    `done.json`/`output`; the job owner publishes completion with an atomic
 *    `done.tmp` -> `done.json` rename, whose event names `done.tmp`, so the
 *    completion was missed and the caller reported a false timeout long after the
 *    command had exited 0 (#ZYS12473 class).
 * 2. A finished job is never handed to the terminal holder: only a single still
 *    running job is parkable.
 * 3. Delivery happens exactly once: the `claimed` marker is the one atomic claim,
 *    held by the live owner until a handoff releases it, then taken by whichever
 *    reader (native replay or the broker trigger) reaches the result first.
 */
import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeDurableBash, parkableDurableBash, parkDurableBash, recoverDurableBash, startDurableBash } from "../../src/tools/durable-bash";

/** A job owner that publishes its result the way the real one does: atomically, after a delay. */
function stubOwner(): string {
	const root = mkdtempSync(join(tmpdir(), "durable-bash-"));
	const script = join(root, "owner.sh");
	writeFileSync(script, `#!/bin/sh
case "$1" in
  spawn)
    sid=$2; key=$3; shift 3
    dir="\${JOBS_ROOT:?}/$sid/$key"
    mkdir -p "$dir"
    printf '%s' "$key" >"$dir/identity"
    if [ "\${JOB_DELIVERY_OWNER:-}" = "live" ]; then : >"$dir/claimed"; fi
    printf '%s\\n' "$*" >"$dir/cmd"
    (
      sleep "\${STUB_DELAY:-0.3}"
      printf 'hello-from-job\\n' >"$dir/output.tmp"; mv "$dir/output.tmp" "$dir/output"
      printf '%s\\n' "\${STUB_EXIT:-0}" >"$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"
      printf '{"exit":%s}\\n' "\${STUB_EXIT:-0}" >"$dir/done.tmp"; mv "$dir/done.tmp" "$dir/done.json"
    ) </dev/null >/dev/null 2>&1 &
    printf '%s\\n' "$dir"
    ;;
  kill)
    printf 'killed\\n'
    ;;
esac
`);
	chmodSync(script, 0o755);
	return script;
}

function root(): { path: string; dispose(): void } {
	const path = mkdtempSync(join(tmpdir(), "durable-jobs-"));
	return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

/** Waits for an external process's completion marker; a real-timer loop is the only way to observe another process's clock. */
async function awaitCompletion(dir: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!existsSync(join(dir, "done.json"))) {
		if (Date.now() > deadline) throw new Error("job did not complete");
		await Bun.sleep(10);
	}
}

describe("durable job ownership", () => {
	it("resolves on the atomic rename that publishes completion, not on a filename event", async () => {
		const jobs = root();
		const script = stubOwner();
		process.env.OMP_JOBS_ROOT = jobs.path;
		const record = await startDurableBash(script, { sessionId: "s1", toolCallId: "call", jobId: "job", command: "echo hi" }, jobs.path, { STUB_DELAY: "0.05" });
		expect(record.dir).toBe(join(jobs.path, "s1", "call"));
		expect(readFileSync(join(record.dir, "cmd"), "utf8").trim()).toBe("echo hi");
		const result = await observeDurableBash(script, record, new AbortController().signal);
		expect(result.output).toBe("hello-from-job\n");
		expect(result.exitCode).toBe(0);
		jobs.dispose();
	});

	it("does not hand a finished job to the holder, and the live owner keeps its claim", async () => {
		const jobs = root();
		const script = stubOwner();
		process.env.OMP_JOBS_ROOT = jobs.path;
		const record = await startDurableBash(script, { sessionId: "s2", toolCallId: "call", jobId: "job", command: "echo hi" }, jobs.path, { STUB_DELAY: "0.05" });
		// Registering the observation is synchronous, so a job whose completion is still ahead reads as running.
		const observed = observeDurableBash(script, record, new AbortController().signal);
		expect(parkableDurableBash("s2")?.dir).toBe(record.dir);
		await observed;
		expect(parkableDurableBash("s2")).toBeUndefined();
		expect(parkDurableBash("s2", "call")).toBe(false);
		// The live owner still holds `claimed`, so a replay must not take the result from under it.
		expect(await recoverDurableBash(record)).toBeUndefined();
		jobs.dispose();
	});

	it("hands a running job to the holder and the released claim is then taken exactly once", async () => {
		const jobs = root();
		const script = stubOwner();
		process.env.OMP_JOBS_ROOT = jobs.path;
		const record = await startDurableBash(script, { sessionId: "s3", toolCallId: "call", jobId: "job", command: "sleep 5" }, jobs.path, { STUB_DELAY: "0.2" });
		// Parking is the host stopping the process; the observer is abandoned with it, so this promise
		// is never awaited — the reachable assertions are the released claim and the job state.
		void observeDurableBash(script, record, new AbortController().signal).catch(() => undefined);
		expect(existsSync(join(record.dir, "claimed"))).toBe(true);
		expect(parkableDurableBash("s3")?.dir).toBe(record.dir);
		expect(parkDurableBash("s3", "call")).toBe(true);
		expect(existsSync(join(record.dir, "claimed"))).toBe(false);
		expect(parkableDurableBash("s3")).toBeUndefined();
		await awaitCompletion(record.dir);
		expect(await recoverDurableBash(record)).toContain("hello-from-job");
		expect(await recoverDurableBash(record)).toBeUndefined();
		jobs.dispose();
	});
});
