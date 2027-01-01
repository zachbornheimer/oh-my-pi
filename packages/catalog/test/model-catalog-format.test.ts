import { describe, expect, it } from "bun:test";
import { encodeModelCatalog, getCatalogProvider, openModelCatalog } from "../src/model-catalog-format";
import { getBundledModel, getBundledProviderModelHash } from "../src/models";
import type { Api, Model } from "../src/types";

describe("compact model catalog", () => {
	it("writes provider ids as values, so a digest never sits under a secret-named field", () => {
		// `"alibaba-token-plan":"<digest>"` reads as a credential to secret scanners.
		const provider = "alibaba-token-plan";
		const model = { ...structuredClone(getBundledModel("openrouter", "~anthropic/claude-fable-latest")), provider };
		const text = encodeModelCatalog({ [provider]: { [model.id]: model } });
		expect(text).not.toContain(`"${provider}":`);
		expect(openModelCatalog(JSON.parse(text)).data.providerHashes).toEqual([{ provider, hash: expect.any(String) }]);
	});

	it("serves the bundled digest of a provider that has models", () => {
		expect(getBundledProviderModelHash("openrouter")).toMatch(/^[0-9a-z]+$/);
		expect(getBundledProviderModelHash("missing")).toBeUndefined();
	});
	it("preserves absent and false flags across mask words and compat deltas", () => {
		const original = getBundledModel("openrouter", "~anthropic/claude-fable-latest");
		const first = structuredClone(original);
		const second = structuredClone(original);
		second.id = "alternate";
		const flags: Record<string, boolean> = {};
		for (let i = 0; i < 70; i++) flags[`flag${i.toString().padStart(2, "0")}`] = i % 3 === 0;
		Reflect.set(first, "codecProbe", {
			flags,
			nested: [{ enabled: false }, { enabled: true }, { enabled: undefined }],
		});
		Reflect.set(second, "codecProbe", { flags: { ...flags, flag32: true, flag69: false } });
		if (!first.compat || !second.compat) throw new Error("Expected compat on fixture");
		Reflect.set(first.compat, "codecProbe", false);
		Reflect.deleteProperty(second.compat, "codecProbe");
		const input: Record<string, Record<string, Model<Api>>> = {
			openrouter: { [first.id]: first, [second.id]: second },
		};
		const catalog = openModelCatalog(JSON.parse(encodeModelCatalog(input)));
		const decoded = getCatalogProvider(catalog, "openrouter")!;
		expect(decoded).toEqual(JSON.parse(JSON.stringify(input.openrouter)));
		const decodedHash = Bun.hash(JSON.stringify(Object.values(decoded))).toString(36);
		const openrouterHash = catalog.data.providerHashes?.find(entry => entry.provider === "openrouter")?.hash;
		expect(openrouterHash).toBe(decodedHash);
		expect(getCatalogProvider(catalog, "missing")).toBeUndefined();
	});
});
