import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { findStaleExtensions, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { executeAcpBuiltinSlashCommand } from "../src/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";

function extensionSource(marker: string): string {
	return `export const marker = ${JSON.stringify(marker)};\nexport default function extension() {}\n`;
}

function statusRuntime(extensions: readonly Extension[], output: string[]): SlashCommandRuntime {
	return {
		session: { extensionRunner: { getLoadedExtensions: () => extensions } },
		output: (text: string) => {
			output.push(text);
		},
		reloadPlugins: async () => {},
	} as unknown as SlashCommandRuntime;
}

describe("extensions stale session status", () => {
	let tempDir: TempDir;
	let entryPath: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-ext-stale-");
		entryPath = path.join(tempDir.absolute(), "index.ts");
		fs.writeFileSync(entryPath, extensionSource("before"), "utf-8");
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("marks a live session stale after an extension file changes and /reload-plugins does not clear it", async () => {
		const loaded = await loadExtensions([entryPath], tempDir.absolute());
		expect(loaded.errors).toHaveLength(0);
		expect(await findStaleExtensions(loaded.extensions)).toEqual([]);

		fs.writeFileSync(entryPath, extensionSource("after"), "utf-8");
		const stale = await findStaleExtensions(loaded.extensions);
		expect(stale).toHaveLength(1);
		expect(stale[0]?.changedModules).toEqual(["index.ts"]);

		const output: string[] = [];
		const runtime = statusRuntime(loaded.extensions, output);
		expect(await executeAcpBuiltinSlashCommand("/status", runtime)).toEqual({ consumed: true });
		expect(output[0]).toContain("stale");
		expect(output[0]?.toLowerCase()).toContain("restart omp");

		output.length = 0;
		expect(await executeAcpBuiltinSlashCommand("/reload-plugins", runtime)).toEqual({ consumed: true });
		expect(output[0]).toContain("stale");
		expect(await findStaleExtensions(loaded.extensions)).toHaveLength(1);
	});

	it("reports a session started after the edit as fresh", async () => {
		fs.writeFileSync(entryPath, extensionSource("edited"), "utf-8");
		const loaded = await loadExtensions([entryPath], tempDir.absolute());
		expect(loaded.errors).toHaveLength(0);
		expect(await findStaleExtensions(loaded.extensions)).toEqual([]);

		const output: string[] = [];
		const runtime = statusRuntime(loaded.extensions, output);
		expect(await executeAcpBuiltinSlashCommand("/status", runtime)).toEqual({ consumed: true });
		expect(output[0]).toContain("fresh");
		expect(output[0]?.toLowerCase()).not.toContain("stale");
	});
});
