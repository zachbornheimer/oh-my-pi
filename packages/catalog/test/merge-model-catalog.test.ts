import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	encodeModelCatalog,
	getCatalogProvider,
	getCatalogProviders,
	openModelCatalog,
} from "../src/model-catalog-format";
import type { Api, Model } from "../src/types";

type Catalog = Record<string, Record<string, Model<Api>>>;

const catalogRoot = path.join(import.meta.dir, "..");
const scriptsDir = path.join(catalogRoot, "scripts");
const srcDir = path.join(catalogRoot, "src");
const scriptName = "merge-model-catalog.ts";
const modelsJson = path.join(srcDir, "models.json");
// Decoding and re-encoding the full committed catalog exceeds bun's default 5s test timeout.
const REAL_CATALOG_TIMEOUT_MS = 60_000;

let workDir: string;
let sandbox: string;

beforeAll(() => {
	workDir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-catalog-test-"));
	// A tree with no node_modules anywhere above it: /tmp, not the repository.
	sandbox = path.join(workDir, "sandbox");
	fs.cpSync(scriptsDir, path.join(sandbox, "packages/catalog/scripts"), { recursive: true });
	fs.cpSync(srcDir, path.join(sandbox, "packages/catalog/src"), { recursive: true });
});

afterAll(() => {
	fs.rmSync(workDir, { recursive: true, force: true });
});

function decodeCatalog(text: string): Catalog {
	const catalog = openModelCatalog(JSON.parse(text));
	const result: Catalog = {};
	for (const provider of getCatalogProviders(catalog)) result[provider] = getCatalogProvider(catalog, provider)!;
	return result;
}

/** A real row from the committed catalog, used as a realistic fixture. */
function realRow(): Model<Api> {
	const catalog = decodeCatalog(fs.readFileSync(modelsJson, "utf8"));
	for (const models of Object.values(catalog)) {
		for (const model of Object.values(models)) return model;
	}
	throw new Error("models.json has no rows");
}

function row(template: Model<Api>, provider: string, id: string, patch: Record<string, unknown> = {}): Model<Api> {
	return { ...structuredClone(template), provider, id, name: id, ...patch } as Model<Api>;
}

const template = realRow();

function baseCatalog(): Catalog {
	return {
		alpha: { "a-1": row(template, "alpha", "a-1"), "a-2": row(template, "alpha", "a-2") },
		beta: { "b-1": row(template, "beta", "b-1") },
	};
}

function runMerge(base: string, ours: string, theirs: string) {
	return Bun.spawnSync([process.execPath, path.join("packages/catalog/scripts", scriptName), base, ours, theirs], {
		cwd: sandbox,
		stdout: "pipe",
		stderr: "pipe",
	});
}

/** The catalog as a topic that names its digest records commits it. */
function encodeWithNamedHashes(catalog: Catalog): string {
	const data = JSON.parse(encodeModelCatalog(catalog));
	if (!Array.isArray(data.providerHashes)) {
		data.providerHashes = Object.entries(data.providerHashes).map(([provider, hash]) => ({ provider, hash }));
	}
	return JSON.stringify(data);
}

function merge(base: Catalog, ours: Catalog, theirs: Catalog, encodeTheirs = encodeModelCatalog) {
	const files = {
		base: path.join(workDir, "base.json"),
		ours: path.join(workDir, "ours.json"),
		theirs: path.join(workDir, "theirs.json"),
	};
	fs.writeFileSync(files.base, encodeModelCatalog(base));
	const oursText = encodeModelCatalog(ours);
	fs.writeFileSync(files.ours, oursText);
	fs.writeFileSync(files.theirs, encodeTheirs(theirs));
	const result = runMerge(files.base, files.ours, files.theirs);
	return {
		exitCode: result.exitCode,
		stderr: result.stderr.toString(),
		oursText,
		output: fs.readFileSync(files.ours, "utf8"),
	};
}

describe("merge-model-catalog", () => {
	it("keeps named digest records when a side commits them, whatever the tree's encoder writes", () => {
		// `"alibaba-token-plan":"<digest>"` reads as a credential to secret scanners.
		const provider = "alibaba-token-plan";
		const ours = { ...baseCatalog(), gamma: { "g-1": row(template, "gamma", "g-1") } };
		const theirs = { ...baseCatalog(), [provider]: { "t-1": row(template, provider, "t-1") } };
		const result = merge(baseCatalog(), ours, theirs, encodeWithNamedHashes);
		expect(result.exitCode).toBe(0);
		expect(result.output).not.toContain(`"${provider}":`);
		expect(JSON.parse(result.output).providerHashes).toContainEqual({ provider, hash: expect.any(String) });
	});
	it("keeps providers added independently on both sides", () => {
		const base = baseCatalog();
		const ours = { ...baseCatalog(), gamma: { "g-1": row(template, "gamma", "g-1") } };
		const theirs = { ...baseCatalog(), delta: { "d-1": row(template, "delta", "d-1") } };
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(0);
		const merged = decodeCatalog(result.output);
		expect(Object.keys(merged)).toEqual(["alpha", "beta", "delta", "gamma"]);
		expect(Object.keys(merged.gamma)).toEqual(["g-1"]);
		expect(Object.keys(merged.delta)).toEqual(["d-1"]);
		expect(result.output).toBe(encodeModelCatalog(merged));
	});

	it("combines a row update on one side with a provider added on the other", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 12345 });
		const theirs = { ...baseCatalog(), gamma: { "g-1": row(template, "gamma", "g-1") } };
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(0);
		const merged = decodeCatalog(result.output);
		expect(merged.alpha["a-1"].contextWindow).toBe(12345);
		expect(merged.gamma["g-1"].id).toBe("g-1");
		expect(Object.keys(merged.alpha)).toEqual(["a-1", "a-2"]);
	});

	it("applies a row removal from one side and an edit of another row from the other", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		delete ours.alpha["a-2"];
		const theirs = baseCatalog();
		theirs.beta["b-1"] = row(template, "beta", "b-1", { contextWindow: 777 });
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(0);
		const merged = decodeCatalog(result.output);
		expect(Object.keys(merged.alpha)).toEqual(["a-1"]);
		expect(merged.beta["b-1"].contextWindow).toBe(777);
	});

	it("accepts the same change made on both sides", () => {
		const base = baseCatalog();
		const changed = baseCatalog();
		changed.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 4242 });
		const result = merge(base, changed, structuredClone(changed));
		expect(result.exitCode).toBe(0);
		expect(decodeCatalog(result.output).alpha["a-1"].contextWindow).toBe(4242);
	});

	it("exits 1 naming the row and leaves the current file unchanged when a row changed differently", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 111 });
		const theirs = baseCatalog();
		theirs.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 222 });
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("alpha/a-1");
		expect(result.stderr).not.toContain("alpha/a-2");
		expect(result.output).toBe(result.oursText);
	});

	it("merges a row changed on both sides per property when no property conflicts", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 111, maxTokens: 999 });
		const theirs = baseCatalog();
		theirs.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 111, name: "renamed" });
		const result = merge(base, ours, theirs);
		expect(result.stderr).toBe("");
		expect(result.exitCode).toBe(0);
		const merged = decodeCatalog(result.output).alpha["a-1"];
		expect(merged.contextWindow).toBe(111);
		expect(merged.maxTokens).toBe(999);
		expect(merged.name).toBe("renamed");
		expect(Object.keys(decodeCatalog(result.output).alpha)).toEqual(["a-1", "a-2"]);
	});

	it("treats an object property as one value when both sides change it differently", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { cost: { ...template.cost, input: 1 } });
		const theirs = baseCatalog();
		theirs.alpha["a-1"] = row(template, "alpha", "a-1", { cost: { ...template.cost, output: 2 } });
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("alpha/a-1 (cost)");
		expect(result.output).toBe(result.oursText);
	});

	it("names the property that both sides changed to different values", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 111, maxTokens: 5 });
		const theirs = baseCatalog();
		theirs.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 222, maxTokens: 5 });
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("alpha/a-1 (contextWindow)");
		expect(result.stderr).not.toContain("maxTokens");
		expect(result.output).toBe(result.oursText);
	});

	it("conflicts when both sides add the same row with a differing property", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-3"] = row(template, "alpha", "a-3", { contextWindow: 111 });
		const theirs = baseCatalog();
		theirs.alpha["a-3"] = row(template, "alpha", "a-3", { contextWindow: 222 });
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("alpha/a-3 (contextWindow)");
		expect(result.output).toBe(result.oursText);
	});

	it("treats a row changed on one side and deleted on the other as a conflict", () => {
		const base = baseCatalog();
		const ours = baseCatalog();
		ours.alpha["a-1"] = row(template, "alpha", "a-1", { contextWindow: 111 });
		const theirs = baseCatalog();
		delete theirs.alpha["a-1"];
		const result = merge(base, ours, theirs);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("alpha/a-1");
		expect(result.output).toBe(result.oursText);
	});

	it("exits 1 with a clear message for a file that is not a compact catalog", () => {
		const good = path.join(workDir, "good.json");
		const bad = path.join(workDir, "bad.json");
		fs.writeFileSync(good, encodeModelCatalog(baseCatalog()));
		fs.writeFileSync(bad, '{"not":"a catalog"}\n');
		const before = fs.readFileSync(good, "utf8");
		const result = runMerge(good, good, bad);
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("bad.json");
		expect(result.stderr.toString()).toContain("not a valid compact model catalog");
		expect(fs.readFileSync(good, "utf8")).toBe(before);
	});

	it(
		"reproduces the committed models.json byte for byte when nothing changed",
		() => {
			const text = fs.readFileSync(modelsJson, "utf8");
			const base = path.join(workDir, "real-base.json");
			const ours = path.join(workDir, "real-ours.json");
			const theirs = path.join(workDir, "real-theirs.json");
			for (const file of [base, ours, theirs]) fs.writeFileSync(file, text);
			const result = runMerge(base, ours, theirs);
			expect(result.stderr.toString()).toBe("");
			expect(result.exitCode).toBe(0);
			expect(fs.readFileSync(ours, "utf8")).toBe(text);
		},
		REAL_CATALOG_TIMEOUT_MS,
	);

	it("runs in a tree without node_modules", () => {
		expect(fs.existsSync(path.join(sandbox, "node_modules"))).toBe(false);
		expect(fs.existsSync(path.join(workDir, "node_modules"))).toBe(false);
		const result = merge(baseCatalog(), baseCatalog(), baseCatalog());
		expect(result.stderr).toBe("");
		expect(result.exitCode).toBe(0);
	});
});
