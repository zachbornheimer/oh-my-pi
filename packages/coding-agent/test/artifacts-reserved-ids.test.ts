import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "omp-artifact-reserved-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("ArtifactManager reserved ids", () => {
	it("allocates past the source's spill ids so inherited local://<n> keeps its meaning", async () => {
		const target = join(root, "fork");
		const reserved = join(root, "source");
		mkdirSync(target);
		mkdirSync(reserved);
		writeFileSync(join(target, "2.log"), "fork copy");
		writeFileSync(join(reserved, "0.log"), "source");
		writeFileSync(join(reserved, "7.log"), "source");

		const manager = new ArtifactManager(target, null, undefined, reserved);
		await expect(manager.allocatePath()).resolves.toMatchObject({ id: "8", path: join(target, "8.log") });
	});

	it("reserves nothing when the source root is absent", async () => {
		const target = join(root, "fork");
		mkdirSync(target);
		writeFileSync(join(target, "2.log"), "fork copy");

		const manager = new ArtifactManager(target, null, undefined, join(root, "missing"));
		await expect(manager.allocatePath()).resolves.toMatchObject({ id: "3", path: join(target, "3.log") });
	});

	it("ignores non-spill names and never writes into the reserved root", async () => {
		const target = join(root, "fork");
		const reserved = join(root, "source");
		mkdirSync(target);
		mkdirSync(reserved);
		writeFileSync(join(reserved, "notes.md"), "not a spill");
		writeFileSync(join(reserved, "12.log"), "source");
		const before = await Bun.file(join(reserved, "12.log")).text();

		const manager = new ArtifactManager(target, null, undefined, reserved);
		await expect(manager.allocatePath()).resolves.toMatchObject({ id: "13", path: join(target, "13.log") });
		expect(await Bun.file(join(reserved, "12.log")).text()).toBe(before);
	});
});
