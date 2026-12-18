import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { WorkerInbound, WorkerOutbound } from "../src/eval/js/worker-protocol";

// Set this to the mise-installed candidate to exercise its embedded worker rather than source.
const binary = process.env.OMP_EVAL_TEST_BINARY;

test.skipIf(!binary)(
	"installed worker loads transitive workspace source and rejects missing packages",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workspace-import-"));
		const snapshot = { cwd: root, sessionId: crypto.randomUUID() };
		const messages: WorkerOutbound[] = [];
		let deliver: (() => void) | undefined;
		const worker = Bun.spawn([binary!, "__omp_worker_js_eval_process"], {
			cwd: root,
			stdout: "ignore",
			stderr: "inherit",
			serialization: "advanced",
			ipc(message: WorkerOutbound) {
				messages.push(message);
				deliver?.();
			},
		});
		async function reply(predicate: (message: WorkerOutbound) => boolean): Promise<WorkerOutbound> {
			for (;;) {
				const index = messages.findIndex(predicate);
				if (index >= 0) return messages.splice(index, 1)[0]!;
				const wake = Promise.withResolvers<void>();
				deliver = wake.resolve;
				await wake.promise;
			}
		}
		const send = (message: WorkerInbound) => worker.send(message);
		try {
			await fs.mkdir(path.join(root, "node_modules/@oh-my-pi"), { recursive: true });
			await fs.writeFile(
				path.join(root, "package.json"),
				JSON.stringify({ private: true, type: "module", workspaces: ["packages/*"] }),
			);
			for (const [name, source] of [
				["utils", 'import { leaf } from "@oh-my-pi/pi-natives/path"; export const value = leaf * 2;'],
				["natives", "export const leaf = 21;"],
			] as const) {
				const dir = path.join(root, "packages", name);
				await fs.mkdir(dir, { recursive: true });
				await fs.writeFile(
					path.join(dir, "package.json"),
					JSON.stringify({
						name: `@oh-my-pi/pi-${name}`,
						type: "module",
						exports: { ".": "./index.ts", "./path": "./index.ts" },
					}),
				);
				await fs.writeFile(path.join(dir, "index.ts"), source);
				await fs.symlink(dir, path.join(root, "node_modules/@oh-my-pi", `pi-${name}`), "dir");
			}
			const catalog = path.join(root, "catalog.ts");
			await fs.writeFile(catalog, 'import { value } from "@oh-my-pi/pi-utils"; export const result = value + 1;');
			send({ type: "init", snapshot });
			expect(await reply(m => m.type === "ready" || m.type === "init-failed")).toEqual({ type: "ready" });
			send({
				type: "run",
				runId: "workspace",
				filename: path.join(root, "cell.ts"),
				snapshot,
				// Dynamic imports intentionally exercise the worker's module-loading boundary.
				code: `const catalog = await import(${JSON.stringify(catalog)}); if (catalog.result !== 43) throw new Error('wrong leaf: ' + catalog.result);`,
			});
			expect(await reply(m => m.type === "result")).toEqual({ type: "result", runId: "workspace", ok: true });
			send({
				type: "run",
				runId: "missing",
				filename: path.join(root, "cell.ts"),
				snapshot,
				code: 'await import("omp-intentionally-missing-workspace-package");',
			});
			const missing = await reply(m => m.type === "result");
			expect(missing).toMatchObject({ type: "result", runId: "missing", ok: false });
			if (missing.type === "result" && !missing.ok)
				expect(missing.error.message).toContain("omp-intentionally-missing-workspace-package");
		} finally {
			worker.kill();
			await worker.exited;
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	10_000,
);
