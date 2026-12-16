import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LocalModuleLoader, resolveLinkedPackageEntry } from "../src/eval/js/shared/local-module-loader";

const RESET_HINT = "reset: true";

/** A workspace whose `node_modules/@scope/linked` is a symlink to `packages/linked` (main: ./src/index.ts). */
function createWorkspace(root: string): { importer: string; importerDir: string } {
	const linkedDir = path.join(root, "packages", "linked");
	fs.mkdirSync(path.join(linkedDir, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(linkedDir, "package.json"),
		JSON.stringify({ name: "@scope/linked", version: "1.0.0", main: "./src/index.ts" }),
	);
	fs.writeFileSync(path.join(linkedDir, "src", "index.ts"), "export const linked = 42;\n");
	fs.mkdirSync(path.join(root, "node_modules", "@scope"), { recursive: true });
	fs.symlinkSync("../../packages/linked", path.join(root, "node_modules", "@scope", "linked"), "dir");
	fs.writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ name: "ws", private: true, workspaces: ["packages/*"] }),
	);

	const importerDir = path.join(root, "packages", "consumer", "src", "error");
	fs.mkdirSync(importerDir, { recursive: true });
	fs.writeFileSync(
		path.join(root, "packages", "consumer", "package.json"),
		JSON.stringify({ name: "@scope/consumer" }),
	);
	const importer = path.join(importerDir, "rate-limit.ts");
	fs.writeFileSync(importer, 'import { linked } from "@scope/linked";\nexport const value: number = linked;\n');
	return { importer, importerDir };
}

async function errorOf(run: () => Promise<unknown>): Promise<Error> {
	try {
		await run();
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected the import to fail");
}

describe("JS eval resolution of workspace-linked packages", () => {
	const temps: TempDir[] = [];
	afterEach(() => {
		for (const temp of temps.splice(0)) temp.removeSync();
	});

	function workspace() {
		const temp = TempDir.createSync("@omp-js-linked-");
		temps.push(temp);
		return { root: fs.realpathSync(temp.path()), ...createWorkspace(fs.realpathSync(temp.path())) };
	}

	it("imports a repo source file that depends on a symlinked workspace package", async () => {
		const { importer, importerDir } = workspace();
		const loader = new LocalModuleLoader("linked-ok");
		const previous = Reflect.get(globalThis, "__omp_get_require__");
		Reflect.set(globalThis, "__omp_get_require__", (url: string) => loader.requireForFile(url, importerDir));
		try {
			const result = await loader.resolveForRun(importerDir, importer);
			expect(result.mode).toBe("local");
			if (result.mode === "local") expect(result.value).toMatchObject({ value: 42 });
		} finally {
			Reflect.set(globalThis, "__omp_get_require__", previous);
		}
	});

	it("reads a symlinked workspace package's entry from its own manifest", () => {
		const { root } = workspace();
		const link = path.join(root, "node_modules", "@scope", "linked");
		expect(resolveLinkedPackageEntry(link)).toBe(path.join(root, "packages", "linked", "src", "index.ts"));

		const exportsPkg = path.join(root, "packages", "exp");
		fs.mkdirSync(path.join(exportsPkg, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(exportsPkg, "package.json"),
			JSON.stringify({
				name: "@scope/exp",
				type: "module",
				exports: { ".": { types: "./src/t.d.ts", import: "./src/entry.ts" } },
			}),
		);
		fs.writeFileSync(path.join(exportsPkg, "src", "entry.ts"), "export const e = 1;\n");
		fs.symlinkSync("../../packages/exp", path.join(root, "node_modules", "@scope", "exp"), "dir");
		expect(resolveLinkedPackageEntry(path.join(root, "node_modules", "@scope", "exp"))).toBe(
			path.join(exportsPkg, "src", "entry.ts"),
		);
	});

	it("leaves real (non-linked) package directories to the runtime resolver", () => {
		const { root } = workspace();
		const real = path.join(root, "node_modules", "plain");
		fs.mkdirSync(real, { recursive: true });
		fs.writeFileSync(path.join(real, "package.json"), JSON.stringify({ name: "plain", main: "./i.js" }));
		fs.writeFileSync(path.join(real, "i.js"), "module.exports = 1;\n");
		expect(resolveLinkedPackageEntry(real)).toBeUndefined();
	});

	it("does not blame a stale worker when the package directory predates the first resolve", async () => {
		const { root, importerDir } = workspace();
		// Present before first resolve but unresolvable by Bun: a manifest-less directory.
		const broken = path.join(root, "node_modules", "@scope", "broken");
		fs.mkdirSync(broken, { recursive: true });
		fs.writeFileSync(
			path.join(broken, "package.json"),
			JSON.stringify({ name: "@scope/broken", main: "./missing.js" }),
		);
		const loader = new LocalModuleLoader("linked-broken");
		const error = await errorOf(() => loader.resolveForRun(importerDir, "@scope/broken"));
		expect(error.message).not.toContain(RESET_HINT);
	});

	it("keeps the reset hint when the package really was installed after the first resolve", async () => {
		const { root, importerDir } = workspace();
		const loader = new LocalModuleLoader("linked-late");
		// First resolve: package absent. Bun caches the directory listing for this worker.
		const first = await errorOf(() => loader.resolveForRun(importerDir, "@scope/late"));
		expect(first.message).not.toContain(RESET_HINT);
		const late = path.join(root, "node_modules", "@scope", "late");
		fs.mkdirSync(late, { recursive: true });
		fs.writeFileSync(path.join(late, "package.json"), JSON.stringify({ name: "@scope/late", main: "./index.js" }));
		fs.writeFileSync(path.join(late, "index.js"), "export const late = 1;\n");
		const second = await errorOf(() => loader.resolveForRun(importerDir, "@scope/late"));
		expect(second.message).toContain(RESET_HINT);
	});
});
