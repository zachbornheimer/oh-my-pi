import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveInstalledPackageEntry } from "../../src/eval/js/shared/local-module-loader";

const roots: string[] = [];

function installPackage(manifest: Record<string, unknown>, files: string[]): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pkg-entry-"));
	roots.push(root);
	const dir = path.join(root, "node_modules", "pkg");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pkg", ...manifest }));
	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), "export {};\n");
	}
	return dir;
}

describe("resolveInstalledPackageEntry", () => {
	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	it("uses a subdirectory `main` (type: module)", () => {
		const dir = installPackage({ type: "module", main: "src/main.mjs" }, ["src/main.mjs"]);
		expect(resolveInstalledPackageEntry("pkg", dir)).toBe(path.join(dir, "src/main.mjs"));
	});

	it("appends an extension to an extensionless `main`", () => {
		const dir = installPackage({ main: "lib/index" }, ["lib/index.js"]);
		expect(resolveInstalledPackageEntry("pkg", dir)).toBe(path.join(dir, "lib/index.js"));
	});

	it("prefers `exports` over `main` and picks the import condition", () => {
		const dir = installPackage(
			{ main: "old.js", exports: { ".": { types: "./index.d.ts", import: "./src/index.ts" } } },
			["old.js", "src/index.ts"],
		);
		expect(resolveInstalledPackageEntry("pkg", dir)).toBe(path.join(dir, "src/index.ts"));
	});

	it("resolves exports subpaths and wildcard patterns", () => {
		const dir = installPackage({ exports: { ".": "./a.js", "./sub/*": "./dist/*.js" } }, ["a.js", "dist/x.js"]);
		expect(resolveInstalledPackageEntry("pkg", dir)).toBe(path.join(dir, "a.js"));
		expect(resolveInstalledPackageEntry("pkg/sub/x", dir)).toBe(path.join(dir, "dist/x.js"));
		expect(resolveInstalledPackageEntry("pkg/missing", dir)).toBeUndefined();
	});

	it("falls back to index.js with no main or exports", () => {
		const dir = installPackage({}, ["index.js"]);
		expect(resolveInstalledPackageEntry("pkg", dir)).toBe(path.join(dir, "index.js"));
	});

	it("refuses an entry that escapes the package directory", () => {
		const dir = installPackage({ main: "../../outside.js" }, []);
		fs.writeFileSync(path.join(dir, "../../outside.js"), "");
		expect(resolveInstalledPackageEntry("pkg", dir)).toBeUndefined();
	});
});
