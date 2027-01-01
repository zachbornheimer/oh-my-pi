#!/usr/bin/env bun
/**
 * Three-way merge driver for the generated compact model catalog
 * (`packages/catalog/src/models.json`).
 *
 *   bun packages/catalog/scripts/merge-model-catalog.ts <base> <ours> <theirs>
 *
 * Arguments are git's `%O %A %B`. The merged catalog is written to <ours> and
 * the process exits 0. Rows are merged per `provider/model`: the side that
 * differs from base wins and identical changes agree. A row changed on both
 * sides is merged per top-level property the same way, treating each property
 * value as atomic. A property changed differently on both sides, or a row
 * changed on one side and deleted on the other, conflicts the row. Conflicting
 * rows are listed on stderr, <ours> is left untouched and the exit code is 1,
 * as it is for an input that is not a compact catalog.
 *
 * The output is `encodeModelCatalog` over the merged rows, exactly what
 * generate-models.ts writes, so a merge with no changes reproduces the file.
 *
 * This script must run in a clone with no installed dependencies: it imports
 * only model-catalog-format.ts, which needs no package at runtime.
 */
import * as fs from "node:fs";
import {
	encodeModelCatalog,
	getCatalogProvider,
	getCatalogProviders,
	openModelCatalog,
} from "../src/model-catalog-format";
import type { Api, Model } from "../src/types";

type Catalog = Record<string, Record<string, Model<Api>>>;

/** Canonical text of a row: object keys sorted, undefined properties dropped like JSON does. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(entry => (entry === undefined ? "null" : canonical(entry))).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
		return `{${Object.keys(record)
			.filter(key => record[key] !== undefined)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonical(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

class InvalidCatalogError extends Error {}

function decodeCatalog(file: string): Catalog {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		throw new InvalidCatalogError(`${file}: cannot read file: ${(error as Error).message}`);
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			!("providers" in parsed) ||
			!Array.isArray(parsed.providers) ||
			!("nodes" in parsed) ||
			!Array.isArray(parsed.nodes)
		) {
			throw new Error("missing providers or nodes");
		}
		const catalog = openModelCatalog(parsed);
		const result: Catalog = {};
		for (const provider of getCatalogProviders(catalog)) result[provider] = getCatalogProvider(catalog, provider)!;
		return result;
	} catch (error) {
		throw new InvalidCatalogError(`${file}: not a valid compact model catalog: ${(error as Error).message}`);
	}
}

/** True for a catalog that commits its provider digests as `{ provider, hash }` records. Only call on a decodable file. */
function namesProviderHashes(file: string): boolean {
	const data: { providerHashes?: unknown } = JSON.parse(fs.readFileSync(file, "utf8"));
	return Array.isArray(data.providerHashes);
}

/**
 * The tree's encoder predates the side that names its digests until that side is merged, and would write
 * `"<provider>-token-plan":"<digest>"`, which secret scanners read as a credential.
 */
function nameProviderHashes(text: string): string {
	const data: { providerHashes?: unknown } = JSON.parse(text);
	if (data.providerHashes === undefined || Array.isArray(data.providerHashes)) return text;
	const named = Object.entries(data.providerHashes as Record<string, string>).map(([provider, hash]) => ({
		provider,
		hash,
	}));
	return JSON.stringify({ ...data, providerHashes: named });
}
export type MergeResult = { merged: string } | { conflicts: string[] };

/** Canonical text of a present value; absent is its own text so a deletion is visible. */
function propertyText(row: Model<Api> | undefined, key: string): string {
	if (row === undefined || !Object.hasOwn(row, key)) return "absent";
	const value = (row as unknown as Record<string, unknown>)[key];
	return value === undefined ? "undefined" : canonical(value);
}

/**
 * Merge one row per top-level property. Returns the merged row, or the names of
 * the properties both sides changed differently. An absent row has no properties.
 */
function mergeRow(
	baseRow: Model<Api> | undefined,
	ourRow: Model<Api> | undefined,
	theirRow: Model<Api> | undefined,
): { row: Model<Api> } | { properties: string[] } {
	const keys = new Set([...Object.keys(baseRow ?? {}), ...Object.keys(ourRow ?? {}), ...Object.keys(theirRow ?? {})]);
	const merged: Record<string, unknown> = {};
	const conflicts: string[] = [];
	for (const key of keys) {
		const baseText = propertyText(baseRow, key);
		const ourText = propertyText(ourRow, key);
		const theirText = propertyText(theirRow, key);
		let picked: Model<Api> | undefined;
		if (ourText === theirText || theirText === baseText) picked = ourRow;
		else if (ourText === baseText) picked = theirRow;
		else {
			conflicts.push(key);
			continue;
		}
		if (picked !== undefined && Object.hasOwn(picked, key)) {
			merged[key] = (picked as unknown as Record<string, unknown>)[key];
		}
	}
	if (conflicts.length > 0) return { properties: conflicts.sort() };
	return { row: merged as unknown as Model<Api> };
}

/** Three-way merge of decoded catalogs; returns the encoded result or the conflicting `provider/model` rows. */
export function mergeCatalogs(base: Catalog, ours: Catalog, theirs: Catalog): MergeResult {
	const merged: Catalog = {};
	const conflicts: string[] = [];
	const providers = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
	for (const provider of providers) {
		const b = base[provider];
		const o = ours[provider];
		const t = theirs[provider];
		const ids = new Set([...Object.keys(b ?? {}), ...Object.keys(o ?? {}), ...Object.keys(t ?? {})]);
		const rows: Record<string, Model<Api>> = {};
		for (const id of ids) {
			const baseRow = b?.[id];
			const ourRow = o?.[id];
			const theirRow = t?.[id];
			const baseText = baseRow === undefined ? undefined : canonical(baseRow);
			const ourText = ourRow === undefined ? undefined : canonical(ourRow);
			const theirText = theirRow === undefined ? undefined : canonical(theirRow);
			let picked: Model<Api> | undefined;
			if (ourText === theirText || theirText === baseText) picked = ourRow;
			else if (ourText === baseText) picked = theirRow;
			else if (ourRow !== undefined && theirRow !== undefined) {
				const mergedRow = mergeRow(baseRow, ourRow, theirRow);
				if ("properties" in mergedRow) conflicts.push(`${provider}/${id} (${mergedRow.properties.join(", ")})`);
				else picked = mergedRow.row;
			} else {
				conflicts.push(`${provider}/${id}`);
				continue;
			}
			if (picked !== undefined) rows[id] = picked;
		}
		// A provider with no rows survives only if the three-way merge of its presence keeps it.
		const inBase = b !== undefined;
		const inOurs = o !== undefined;
		const inTheirs = t !== undefined;
		const keptEmpty = inOurs === inTheirs ? inOurs : inOurs === inBase ? inTheirs : inOurs;
		if (keptEmpty || Object.keys(rows).length > 0) merged[provider] = rows;
	}
	if (conflicts.length > 0) return { conflicts: conflicts.sort() };
	return { merged: encodeModelCatalog(merged) };
}

function main(args: string[]): number {
	if (args.length !== 3) {
		console.error("usage: merge-model-catalog.ts <base> <ours> <theirs>");
		return 1;
	}
	const [baseFile, oursFile, theirsFile] = args;
	try {
		const result = mergeCatalogs(decodeCatalog(baseFile), decodeCatalog(oursFile), decodeCatalog(theirsFile));
		if ("conflicts" in result) {
			console.error(`model catalog merge conflict in ${result.conflicts.length} row(s):`);
			for (const row of result.conflicts) console.error(row);
			return 1;
		}
		const named = namesProviderHashes(oursFile) || namesProviderHashes(theirsFile);
		fs.writeFileSync(oursFile, named ? nameProviderHashes(result.merged) : result.merged);
		return 0;
	} catch (error) {
		if (error instanceof InvalidCatalogError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
