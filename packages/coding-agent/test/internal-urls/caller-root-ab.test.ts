import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ContentSearch } from "@oh-my-pi/pi-coding-agent/tools/jfind/content-search";
import { ShellFsOp } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";
import { readText, sessionJsonl, userMessage } from "../helpers/ucodingagen8";

/** Directory a roster scan reads for a root (`<sessionFile>` minus `.jsonl`). */
function scanDir(sessionFile: string): string {
	return sessionFile.slice(0, -".jsonl".length);
}

function countReaddirs(readdirs: string[], dir: string): number {
	return readdirs.filter(target => target === dir).length;
}

/** Spy on `fs.promises.readdir` (the binding the roster scan uses), recording each scanned directory. */
function spyOnReaddirs(readdirs: string[]): void {
	const realReaddir = fs.promises.readdir;
	spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike) => {
		readdirs.push(String(target));
		return realReaddir(target, { withFileTypes: true });
	}) as unknown as typeof fs.promises.readdir);
}

function makeSession(cwd: string, sessionFile: string | null = null): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "grep.contextBefore": 0, "grep.contextAfter": 0 }),
	};
}

async function setupRoot(dir: string, label: string) {
	const root = path.join(dir, label.toLowerCase(), "main.jsonl");
	const child = path.join(scanDir(root), "Worker.jsonl");
	const artifact = path.join(scanDir(root), "Worker.md");
	await Bun.write(root, sessionJsonl(label));
	await Bun.write(
		child,
		sessionJsonl("worker", [
			{ type: "session_init", id: "init", systemPrompt: "review", task: `task-${label}`, tools: ["read"] },
			{ type: "message", id: "m", message: userMessage(`secret-${label}-line`) },
		]),
	);
	await Bun.write(artifact, `${label} OUTPUT`);
	return { root, child, artifact };
}

/** Install the A/B trap: B's roster scan ran first AND the global Main ref is B. */
async function installGlobalMainB(registry: AgentRegistryApi, rootB: string): Promise<void> {
	await ensurePersistedRoster(registry, rootB);
	registry.register({
		id: MAIN_AGENT_ID,
		displayName: MAIN_AGENT_ID,
		kind: "main",
		session: null,
		sessionFile: rootB,
		status: "running",
	});
}

describe("internal URL tools resolve against the caller root (A/B same ids)", () => {
	let tmp: TempDir;
	let dir: string;
	let readdirs: string[];
	let rootA: string;
	let rootB: string;
	let childA: string;
	let childB: string;
	let artifactA: string;
	let artifactB: string;

	function reset() {
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
	}

	beforeEach(async () => {
		reset();
		tmp = TempDir.createSync("@caller-root-ab-");
		dir = tmp.path();
		({ root: rootA, child: childA, artifact: artifactA } = await setupRoot(dir, "A"));
		({ root: rootB, child: childB, artifact: artifactB } = await setupRoot(dir, "B"));
		readdirs = [];
		spyOnReaddirs(readdirs);
		await installGlobalMainB(AgentRegistry.global(), rootB);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		reset();
		await tmp.remove();
	});

	async function grep(root: string, label: "A" | "B", scheme: "history" | "agent") {
		const pattern = (rootLabel: string) =>
			scheme === "history" ? `secret-${rootLabel}-line` : `${rootLabel} OUTPUT`;
		const result = await new GrepTool(makeSession(dir, root)).execute("grep-worker", {
			pattern: pattern(label),
			path: `${scheme}://Worker`,
		});
		const text = readText(result);
		expect(text).toContain(pattern(label));
		expect(text).not.toContain(pattern(label === "A" ? "B" : "A"));
	}

<<<<<<< HEAD
	it("greps the caller's history and output and reuses its settled roster", async () => {
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childB);
		await grep(rootA, "A", "agent");
		await grep(rootA, "A", "history");
		await grep(rootA, "A", "history");
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childA);
=======
		const tool = new ContentSearch(makeSession(dir, rootA));
		const result = await tool.execute("grep-history-a", { pattern: "secret-A-line", path: "history://Worker" });
		const text = getResultText(result);
		expect(text).toContain("secret-A-line");
		expect(text).not.toContain("secret-B-line");
		expect(registry.get("Worker")?.sessionFile).toBe(childA);

		// A settled roster latch: the second resolution reuses it — no re-scan.
		const again = await tool.execute("grep-history-a-again", { pattern: "secret-A-line", path: "history://Worker" });
		expect(getResultText(again)).toContain("secret-A-line");
		// agent:// from the same caller shares the settled latch too.
		const agent = await tool.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(agent)).toContain("A OUTPUT");
		expect(getResultText(agent)).not.toContain("B OUTPUT");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
		expect(countReaddirs(readdirs, scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs, scanDir(rootB))).toBe(1);
	});

<<<<<<< HEAD
=======
	it("grep agent://Worker serves the caller root's output artifact when the global Main is the other root", async () => {
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		const tool = new ContentSearch(makeSession(dir, rootA));
		const result = await tool.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(result)).toContain("A OUTPUT");
		expect(getResultText(result)).not.toContain("B OUTPUT");
	});

>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	it("bash opens the caller root's agent:// output when the global Main is the other root", async () => {
		const open = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
		const openWorker = (context: { cwd: string; sessionFile?: string }) =>
			new InternalUrlFilesystem({ context, tier: "exec" }).handle({
				op: ShellFsOp.Open,
				path: "agent://Worker",
				open,
			});

		expect((await openWorker({ cwd: dir, sessionFile: rootA })).local).toBe(artifactA);

		// No caller session file: keep the pre-existing global behavior (B's
		// Main-owned dir wins) instead of guessing a caller root.
		expect((await openWorker({ cwd: dir })).local).toBe(artifactB);
	});

	it("switching the caller root switches which root's history and agent output win", async () => {
<<<<<<< HEAD
		for (const [root, label] of [
			[rootA, "A"],
			[rootB, "B"],
		] as const) {
			await grep(root, label, "history");
			await grep(root, label, "agent");
		}
		expect(AgentRegistry.global().get("Worker")?.sessionFile).toBe(childB);
=======
		const registry = AgentRegistry.global();
		await installGlobalMainB(registry, rootB);

		// Caller A: A's refs replace B's and A's output wins.
		const toolA = new ContentSearch(makeSession(dir, rootA));
		const aHistory = await toolA.execute("grep-history-a", { pattern: "secret-A-line", path: "history://Worker" });
		expect(getResultText(aHistory)).toContain("secret-A-line");
		expect(getResultText(aHistory)).not.toContain("secret-B-line");
		const aAgent = await toolA.execute("grep-agent-a", { pattern: "A OUTPUT", path: "agent://Worker" });
		expect(getResultText(aAgent)).toContain("A OUTPUT");

		// Caller B: A's re-scan superseded B's latch, so B re-scans exactly
		// once and B's transcript + output win again.
		const toolB = new ContentSearch(makeSession(dir, rootB));
		const bHistory = await toolB.execute("grep-history-b", { pattern: "secret-B-line", path: "history://Worker" });
		expect(getResultText(bHistory)).toContain("secret-B-line");
		expect(getResultText(bHistory)).not.toContain("secret-A-line");
		expect(registry.get("Worker")?.sessionFile).toBe(childB);
		const bAgent = await toolB.execute("grep-agent-b", { pattern: "B OUTPUT", path: "agent://Worker" });
		expect(getResultText(bAgent)).toContain("B OUTPUT");
		expect(getResultText(bAgent)).not.toContain("A OUTPUT");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb

		expect(countReaddirs(readdirs, scanDir(rootA))).toBe(1);
		expect(countReaddirs(readdirs, scanDir(rootB))).toBe(2);
	});

	it("a caller root with no artifacts falls back gracefully to the global registry", async () => {
		const rootC = path.join(dir, "c", "main.jsonl");
<<<<<<< HEAD
		await grep(rootC, "B", "history");
		await grep(rootC, "B", "agent");
=======
		const tool = new ContentSearch(makeSession(dir, rootC));
		const history = await tool.execute("grep-history-c", { pattern: "secret-B-line", path: "history://Worker" });
		expect(getResultText(history)).toContain("secret-B-line");
		const agent = await tool.execute("grep-agent-c", { pattern: "B OUTPUT", path: "agent://Worker" });
		expect(getResultText(agent)).toContain("B OUTPUT");
>>>>>>> edbca2c2b2b1c8bc00c2e45f0f95429b40d3d6bb
	});

	it("agent://Worker/<field> pairs the sidecar with the SAME root as the matched Worker.md", async () => {
		// Root A has no sidecar; root B has one with a different payload. A's
		// caller must never answer with B's sidecar.
		await Bun.write(artifactA, JSON.stringify({ count: 1 }));
		await Bun.write(artifactB, JSON.stringify({ count: 2 }));
		await Bun.write(path.join(dir, "b", "main", "Worker.json"), JSON.stringify({ count: 2 }));

		const router = InternalUrlRouter.instance();
		const resource = await router.resolve("agent://Worker/count", { sessionFile: rootA });
		expect(JSON.parse(resourceText(resource))).toBe(1);
		expect(resource.sourcePath?.endsWith(path.join("a", "main", "Worker.md"))).toBe(true);
	});
});
