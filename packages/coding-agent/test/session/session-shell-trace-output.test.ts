import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFileStream, parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIRST = "alpha-line-of-output\n";
const SECOND = "beta-line-of-output\n";
const EVICTED = "line-the-result-no-longer-shows\n";
const NESTED = "echo nested-command";
const SCRIPT = `bash -c '${NESTED}'`;

function bashResult(content: string): FileEntry {
	const history = [EVICTED, FIRST, SECOND, FIRST].map((text, seq) => ({
		seq,
		t_ns: seq,
		kind: "Output",
		fd: 1,
		text,
	}));
	const units = [
		{ at: 0, line: 1, nodes: [] },
		{ line: 1, source: NESTED, nodes: [] },
	];
	return {
		type: "message",
		id: "r1",
		parentId: null,
		timestamp: "2027-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: content }],
			details: { trace: { v: 1, seq: 4, t_ns: 4, script: SCRIPT, units, history } },
			isError: false,
			timestamp: 0,
		},
	} as FileEntry;
}

function persist(entry: FileEntry): string {
	using dir = TempDir.createSync("shell-trace-output-");
	return JSON.stringify(prepareEntryForPersistence(entry, new BlobStore(dir.path())));
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(JSON.stringify(needle).slice(1, -1)).length - 1;
}

describe("persisted bash trace text", () => {
	const content = `${FIRST}${SECOND}${FIRST}\nWall time: 0.1 seconds`;

	it("stores text the result and script hold once, and keeps what only the trace holds", () => {
		const entry = bashResult(content);
		const line = persist(entry);

		expect(occurrences(line, FIRST)).toBe(2); // printed twice, both in `content`
		expect(occurrences(line, SECOND)).toBe(1);
		expect(occurrences(line, EVICTED)).toBe(1);
		expect(occurrences(line, NESTED)).toBe(1);
		// The live entry is not slimmed.
		expect(entry).toEqual(bashResult(content));
	});

	it("restores the text on both session read paths", async () => {
		const line = `${persist(bashResult(content))}\n`;
		expect(parseSessionContent(line).entries[0]).toEqual(bashResult(content));

		using dir = TempDir.createSync("shell-trace-stream-");
		const file = path.join(dir.path(), "session.jsonl");
		await Bun.write(file, line);
		expect((await loadEntriesFromFileStream(file)).entries[0]).toEqual(bashResult(content));
	});

	it("keeps the history whole when a rewrite has replaced the content", () => {
		const shaken = bashResult("[output removed to save context]");
		const line = persist(shaken);

		expect(occurrences(line, SECOND)).toBe(1);
		expect(parseSessionContent(`${line}\n`).entries[0]).toEqual(shaken);
	});
});
