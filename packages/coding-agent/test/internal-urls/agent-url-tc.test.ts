/**
 * A `tc_N` id is a promoted tool_call job owned by proc://. Resolving
 * `agent://tc_N` must name that URL, not `history://`, which lists agent
 * transcripts. The handler is resolved directly so this proof does not load
 * sibling schemes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

let tempDir: string;
let rootSessionFile: string;
const handler = new AgentProtocolHandler();

function reset() {
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
}

async function miss(url: string): Promise<Error | undefined> {
	const parsed = parseInternalUrl(url);
	if (!parsed) throw new Error(`unparsed ${url}`);
	return handler.resolve(parsed, { sessionFile: rootSessionFile }).then(
		() => undefined,
		(err: unknown) => err as Error,
	);
}

describe("agent:// not-found hint for a tc_ job id", () => {
	beforeEach(async () => {
		reset();
		tempDir = mkdtempSync(path.join(os.tmpdir(), "omp-agent-tc-"));
		rootSessionFile = path.join(tempDir, "session.jsonl");
		await fs.mkdir(rootSessionFile.slice(0, -6), { recursive: true });
		AgentRegistry.global().register({
			id: "Main",
			displayName: "main",
			kind: "main",
			session: {
				messages: [],
				sessionManager: { getArtifactsDir: () => rootSessionFile.slice(0, -6) },
			} as never,
			sessionFile: rootSessionFile,
		});
	});

	afterEach(() => {
		reset();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("names proc://tc_1 for a missing tc_ id instead of history://", async () => {
		const error = await miss("agent://tc_1");

		expect(error?.message).toContain("proc://tc_1");
		expect(error?.message).not.toContain("List agents with history://");
	});

	it("keeps the history:// hint for an unknown agent name", async () => {
		const error = await miss("agent://no-such-agent");

		expect(error?.message.split("\n")[0]).toBe("Not found: no-such-agent");
		expect(error?.message).toContain("List agents with history://");
	});
});
