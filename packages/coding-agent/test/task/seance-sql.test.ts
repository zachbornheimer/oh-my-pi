import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { SessionManager } from "../../src/session/session-manager";
import {
	resolveSessionStorage,
	requireResolvedSessionStorage,
	resetSessionStorageForTesting,
	setSessionStorageForTesting,
} from "../../src/session/session-storage-env";
import type { SessionStorage } from "../../src/session/session-storage";
import { HistoryProtocolHandler } from "../../src/internal-urls/history-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { resolveSeanceSource } from "../../src/task/seance";
import { seanceIsolationOptions } from "../../src/task/seance-policy";
import { LocalProtocolHandler } from "../../src/internal-urls/local-protocol";

describe("SQL-only seance source and nested history", () => {
	let previous: SessionStorage;
	let storage: SessionStorage;
	let cwd: string;
	let sessionDir: string;
	let source: SessionManager;
	let readSpy: { mockRestore(): void } | undefined;
	beforeEach(async () => {
		previous = requireResolvedSessionStorage();
		resetSessionStorageForTesting();
		storage = await resolveSessionStorage();
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "seance-sql-"));
		sessionDir = path.join(cwd, "sessions");
		source = SessionManager.create(cwd, sessionDir, storage);
		source.appendMessage({
			role: "user",
			content: [{ type: "text", text: "source evidence" }],
			timestamp: Date.now(),
		});
		await source.setSessionName("Historical consult title", "user");
		await source.ensureOnDisk();
		await source.flush();
	});
	afterEach(async () => {
		readSpy?.mockRestore();
		readSpy = undefined;
		try {
			await source?.close();
		} finally {
			resetSessionStorageForTesting();
			setSessionStorageForTesting(previous);
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
	it("resolves path and id solely from the shared SQL store", async () => {
		const file = source.getSessionFile()!;
		expect(await fs.stat(file).catch(() => undefined)).toBeUndefined();
		const byPath = await resolveSeanceSource(file, { cwd, sessionDirHint: sessionDir, storage });
		expect(byPath.file).toBe(file);
		expect(
			(await resolveSeanceSource(source.getSessionId(), { cwd, sessionDirHint: sessionDir, storage })).file,
		).toBe(file);
		expect((await resolveSeanceSource("Historical consult", { cwd, sessionDirHint: sessionDir, storage })).file).toBe(
			file,
		);
		await expect(
			resolveSeanceSource("missing-session", { cwd, sessionDirHint: sessionDir, storage }),
		).rejects.toThrow(/not found/);
	});
	it("forks source history into an isolated, durable SQL consult", async () => {
		const childFile = path.join(cwd, "consult.jsonl");
		const child = await SessionManager.forkFrom(source.getSessionFile()!, cwd, sessionDir, storage, {
			sessionFile: childFile,
			seance: true,
			resetInheritedCost: true,
			copyArtifacts: false,
		});
		try {
			expect(child.getStorage()).toBe(storage);
			expect(child.getSeanceSourceArtifactsDir()).toBe(source.getArtifactsDir());
			expect(child.getHeader()?.seanceSource).toBe(source.getSessionFile()!);
			expect(child.getEntries().filter(entry => entry.type === "message")).toHaveLength(1);
			await child.flush();
			expect(await fs.stat(childFile).catch(() => undefined)).toBeUndefined();
		} finally {
			await child.close();
		}
		expect(seanceIsolationOptions(cwd)).toMatchObject({
			disableExtensionDiscovery: true,
			restrictToolNames: true,
			enableMCP: false,
			enableIrc: false,
			spawns: "",
			customTools: undefined,
		});
	});
	it("reserves source artifact ids without writing into the source", async () => {
		const root = path.join(source.getArtifactsDir()!, "local");
		await fs.mkdir(root, { recursive: true });
		await fs.writeFile(path.join(root, "7.log"), "source spill");
		const child = await SessionManager.forkFrom(source.getSessionFile()!, cwd, sessionDir, storage, {
			seance: true,
			copyArtifacts: false,
		});
		try {
			const saved = await child.getArtifactManager().save("consult spill");
			expect(saved).toBe("8");
			const resource = await new LocalProtocolHandler().resolve(parseInternalUrl("local://7.log"), {
				seanceSourceArtifactsDir: source.getArtifactsDir()!,
				localProtocolOptions: {
					getArtifactsDir: () => child.getArtifactsDir(),
					getSessionId: () => child.getSessionId(),
				},
			});
			expect(resource.content).toContain("source spill");
			expect(await fs.readFile(path.join(root, "7.log"), "utf8")).toBe("source spill");
			expect(await fs.stat(path.join(root, "8.log")).catch(() => undefined)).toBeUndefined();
		} finally {
			await child.close();
		}
	});
	it("nested history cannot read transcript bytes from disk or another source", async () => {
		const artifacts = source.getArtifactsDir()!;
		const childFile = path.join(artifacts, "Child.jsonl");
		const header = { ...source.getHeader()!, id: "child-id", parentSession: source.getSessionFile()! };
		await storage.writeText(
			childFile,
			[
				header,
				{
					type: "message",
					id: "m",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: {
						role: "user",
						content: [{ type: "text", text: "SQL child evidence" }],
						timestamp: Date.now(),
					},
				},
			]
				.map(value => JSON.stringify(value))
				.join("\n") + "\n",
		);
		const grandchild = path.join(artifacts, "Child", "Grandchild.jsonl");
		await storage.writeText(grandchild, await storage.readText(childFile));
		readSpy = spyOn(fs, "readFile").mockImplementation(async () => {
			throw new Error("transcript disk read forbidden");
		});
		const handler = new HistoryProtocolHandler();
		const context = { seanceSourceArtifactsDir: artifacts };
		const result = await handler.resolve(parseInternalUrl("history://Child"), context);
		expect(result.content).toContain("SQL child evidence");
		expect((await handler.resolve(parseInternalUrl("history://Grandchild"), context)).content).toContain(
			"SQL child evidence",
		);
		expect((await handler.resolve(parseInternalUrl("history://"), context)).content).toContain("Child");
		await expect(handler.resolve(parseInternalUrl("history://Unrelated"), context)).rejects.toThrow(
			/not in the consulted source/,
		);
		expect(await handler.complete(undefined, context)).toEqual([
			{ value: "Child", description: "consulted source (SQL)" },
			{ value: "Grandchild", description: "consulted source (SQL)" },
		]);
		expect(readSpy).not.toHaveBeenCalled();
	});
});
