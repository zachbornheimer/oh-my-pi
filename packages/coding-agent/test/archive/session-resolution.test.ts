import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { resolveSessionFile } from "../../src/archive/archive";
import { createArchivePrelude } from "../../src/archive/prelude-definition";
import { Settings } from "../../src/config/settings";
import { closeSessionIndex } from "../../src/session/session-index";
import { sessionDirForCwd } from "../../src/session/session-paths";
import type { ToolSession } from "../../src/tools";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const id = "01a241bc-4a19-71a2-9f8f-60d118781bac";
let root: string;
let directory: string;

async function read(action: string, ref = id) {
	const session = { cwd: root, settings: Settings.isolated() } as unknown as ToolSession;
	return createArchivePrelude(session).invoke({ action, id: ref }, { session, toolCallId: "resolution-test" });
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-archive-resolution-"));
	closeSessionIndex();
	setAgentDir(path.join(root, "agent"));
	directory = path.join(sessionDirForCwd(root), `2026-12-04T15-46-28-505Z_${id}`);
	fs.mkdirSync(path.join(directory, "blobs"), { recursive: true });
	fs.mkdirSync(path.join(directory, "local"));
	fs.writeFileSync(path.join(directory, "changes.jsonl"), "{}\n");
});

afterEach(() => {
	closeSessionIndex();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else setAgentDir(originalAgentDir);
	fs.rmSync(root, { recursive: true, force: true });
});

describe("archive session resolution", () => {
	it("a session id whose match is a directory names the directory and the store read", async () => {
		for (const action of ["messages", "session", "transcript"]) {
			await expect(read(action)).rejects.toThrow(`Transcript is not a file at ${directory};`);
			await expect(read(action)).rejects.toThrow("get_transcript");
		}
	});

	it("rejects a directory with a transcript suffix, including an absolute reference", async () => {
		fs.renameSync(directory, `${directory}.jsonl`);
		await expect(read("messages")).rejects.toThrow(`Transcript is not a file at ${directory}.jsonl;`);
		await expect(read("messages", `${directory}.jsonl`)).rejects.toThrow("get_transcript");
	});

	it("reports the existing directory rather than an absent transcript path", async () => {
		await expect(read("messages", `${directory}.jsonl`)).rejects.toThrow(`Transcript is not a file at ${directory};`);
	});

	it("resolves a real transcript alongside its session directory and reads its records", async () => {
		const file = `${directory}.jsonl`;
		const records = [
			{ type: "session", version: 3, id, timestamp: "2026-12-04T15:46:28.505Z", cwd: root },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-04T15:46:29.000Z",
				message: { role: "user", content: "hello transcript", timestamp: 1 },
			},
		];
		fs.writeFileSync(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		expect(await resolveSessionFile(id)).toBe(file);
		expect(await resolveSessionFile(id.slice(0, 8))).toBe(file);
		expect(await resolveSessionFile(file)).toBe(file);
		expect(JSON.stringify((await read("messages")).details)).toContain("hello transcript");
	});
});
